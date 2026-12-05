// THE INVENTORY TOOL (design phase table, row 7: "the inventory tool shows every chat once on every device"). It is the instrument the switch-over is judged by.
//
// WHAT IT DOES, in plain words. For ONE device's data folders it lists every chat that device knows about, from every place it can know it:
//   * the original chat files (Claude Code transcripts, YouCoded's own chats),
//   * what today's sync keeps (the Personal space's `Conversations/<provider>/` records and the transcript mirror),
//   * the Mesh store (every version of every chat, its length, and whether the lines are held here or were let go to save space).
// Each copy gets a fingerprint (length, chain value, conversation-chain value). Then `compareInventories` takes the inventories of N devices and says: which chats are on every
// device exactly once (good), which are missing somewhere, which a device holds twice, which have the same id but different content, and which are shown as "two versions".
//
// SAFETY, in order of importance:
//   1. READ ONLY. Nothing is written, moved or deleted. Chat files are opened read-only and never followed through a link.
//   2. FOLDERS ARE ALWAYS NAMED BY THE CALLER, as absolute paths. There is no default and no look at the real home folder; `deviceFolders(home)` only joins names onto the
//      home the caller gives. In tests that is a temp folder. The tool is for copies of a device's data (the owner supplies them for the real rehearsal).
//   3. NO CHAT TEXT in the output or in any log: counts, hashes, chat ids and relative file names only.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { RuntimeKind } from '../store/chain';
import { fingerprintFile } from './fingerprint';
import { reportFailure } from '../../report-failure';

// ---------------------------------------------------------------------------------------------------------------------------------------------- shapes
export interface Copy {
  /** Path below the folder it was found in (never an absolute path). */
  where: string;
  lines: number; convLines: number; hash: string; convHash: string; bytes: number;
  /** An unfinished last line (the feed would not copy it either); 0 when none. */
  torn: number;
  /** Set (and the numbers above are 0) when the file could not be read; the reason is a name, never text of the chat. */
  unreadable?: string;
}
export interface MeshVersion {
  version: string;
  lines: number; convLines: number; hash: string; convHash: string;
  /** `evicted` = the lines were let go on this device (kept on another device); the chain values are still known. */
  stored: 'here' | 'evicted';
  mine?: boolean;
  /** A version the store itself calls damaged, with the store's own word for it. */
  damaged?: string;
}
export interface MeshChat { versions: MeshVersion[]; deleted: boolean }
export interface ChatEntry {
  chatId: string;
  runtime: RuntimeKind;
  /** The original chat files (more than one = the chat id exists in two folders). */
  files: Copy[];
  /** Today's sync: the transcript mirror in the Personal space. */
  mirror: Copy[];
  /** Today's sync has a record (title, flags, ...) for this chat. */
  record: boolean;
  mesh: MeshChat | null;
}
export interface Inventory {
  format: 1;
  device: string;
  chats: ChatEntry[];
  /** Things found that are not chats or could not be read, one short plain line each. Never chat text. */
  problems: string[];
}

/** The Mesh store as the tool needs to see it. Adapters below build this from the running service or from a store handle. */
export interface MeshView { chats(): Promise<Array<{ chatId: string; runtime?: RuntimeKind; versions: MeshVersion[]; deleted: boolean }>> }

export interface InventoryInput {
  /** A label for the device in the output ("Laptop"). */
  device: string;
  /** Absolute. The folder Claude Code writes chats under (`<home>/.claude/projects`). Omit when the device has none. */
  claudeProjectsDir?: string;
  /** Absolute. YouCoded's own chats (`<home>/.youcoded/sessions`). */
  nativeSessionsDir?: string;
  /** Absolute. Today's sync: `<home>/YouCoded/Personal/Conversations`. */
  oldSyncConversationsDir?: string;
  mesh?: MeshView | null;
}

/** The standard layout under a home folder the CALLER names (design 3.1, 3.2). Joins names; looks at nothing. */
export function deviceFolders(home: string): Pick<InventoryInput, 'claudeProjectsDir' | 'nativeSessionsDir' | 'oldSyncConversationsDir'> {
  if (!path.isAbsolute(home)) throw new Error('the home folder must be an absolute path');
  return { claudeProjectsDir: path.join(home, '.claude', 'projects'), nativeSessionsDir: path.join(home, '.youcoded', 'sessions'), oldSyncConversationsDir: path.join(home, 'YouCoded', 'Personal', 'Conversations') };
}

const PROVIDER_RUNTIME: Record<string, RuntimeKind> = { claude: 'claude-code', native: 'native' };

// ---------------------------------------------------------------------------------------------------------------------------------------------- reading folders
async function readdirOrNull(dir: string, problems: string[], label: string): Promise<import('node:fs').Dirent[] | null> {
  try { return await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null; // a folder that is not there is normal (no chats of that kind on this device)
    problems.push(`could not list ${label} (${code ?? 'error'})`);
    return null;
  }
}

async function copyOf(file: string, rel: string, runtime: RuntimeKind, chatId: string, problems: string[]): Promise<Copy | null> {
  let st;
  try { st = await fsp.lstat(file); } catch (e) { problems.push(`could not look at ${rel} (${(e as NodeJS.ErrnoException).code ?? 'error'})`); return null; }
  if (!st.isFile()) return null;                         // a link or anything else is never followed (same rule as the chat feed)
  const fp = await fingerprintFile(file, runtime, chatId);
  if ('unreadable' in fp) return { where: rel, lines: 0, convLines: 0, hash: '', convHash: '', bytes: 0, torn: 0, unreadable: fp.unreadable };
  return { where: rel, ...fp };
}

/** `<root>/<project folder>/<id>.jsonl`, one level deep: exactly how the chat feed finds chats (chat-feed.ts `scan`). */
async function scanProjectFolders(root: string | undefined, runtime: RuntimeKind, into: Map<string, ChatEntry>, kind: 'files' | 'mirror', problems: string[], prefix = ''): Promise<void> {
  if (!root) return;
  const dirs = await readdirOrNull(root, problems, prefix + path.basename(root));
  if (!dirs) return;
  for (const d of dirs.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!d.isDirectory()) continue;
    const files = await readdirOrNull(path.join(root, d.name), problems, `${prefix}${d.name}`);
    if (!files) continue;
    for (const f of files.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!f.isFile() || !f.name.endsWith('.jsonl') || f.name.startsWith('.')) continue;
      const chatId = `${runtime}:${path.basename(f.name, '.jsonl')}`;
      const c = await copyOf(path.join(root, d.name, f.name), `${prefix}${d.name}/${f.name}`, runtime, chatId, problems);
      if (!c) continue;
      entryFor(into, chatId, runtime)[kind].push(c);
    }
  }
}

function entryFor(m: Map<string, ChatEntry>, chatId: string, runtime: RuntimeKind): ChatEntry {
  let e = m.get(chatId);
  if (!e) { e = { chatId, runtime, files: [], mirror: [], record: false, mesh: null }; m.set(chatId, e); }
  return e;
}

export async function takeInventory(input: InventoryInput): Promise<Inventory> {
  for (const [k, v] of Object.entries({ claudeProjectsDir: input.claudeProjectsDir, nativeSessionsDir: input.nativeSessionsDir, oldSyncConversationsDir: input.oldSyncConversationsDir })) {
    if (v !== undefined && !path.isAbsolute(v)) throw new Error(`${k} must be an absolute path (this tool never guesses a folder)`);
  }
  const problems: string[] = [];
  const chats = new Map<string, ChatEntry>();
  await scanProjectFolders(input.claudeProjectsDir, 'claude-code', chats, 'files', problems);
  await scanProjectFolders(input.nativeSessionsDir, 'native', chats, 'files', problems);

  // today's sync: Conversations/<provider>/<id>.json (record) and Conversations/<provider>/transcripts/<project>/<id>.jsonl (mirror)
  const conv = input.oldSyncConversationsDir;
  if (conv) {
    for (const [provider, runtime] of Object.entries(PROVIDER_RUNTIME)) {
      await scanProjectFolders(path.join(conv, provider, 'transcripts'), runtime, chats, 'mirror', problems, `${provider}/transcripts/`);
      const recs = await readdirOrNull(path.join(conv, provider), problems, `${provider} records`);
      for (const r of recs ?? []) {
        if (!r.isFile() || !r.name.endsWith('.json')) continue;
        // a conflict copy ("<id> (from <device>, <date>).json") is today's sync telling us two devices wrote one record: named, not counted as a chat
        if (r.name.includes(' (from ')) { problems.push(`a conflict copy of a record exists in ${provider}`); continue; }
        entryFor(chats, `${runtime}:${path.basename(r.name, '.json')}`, runtime).record = true;
      }
    }
  }

  if (input.mesh) {
    for (const c of await input.mesh.chats()) {
      const runtime: RuntimeKind = c.runtime ?? (c.chatId.startsWith('native:') ? 'native' : 'claude-code');
      entryFor(chats, c.chatId, runtime).mesh = { versions: [...c.versions].sort((a, b) => b.lines - a.lines || (a.version < b.version ? -1 : 1)), deleted: c.deleted };
    }
  }
  return { format: 1, device: input.device, chats: [...chats.values()].sort((a, b) => (a.chatId < b.chatId ? -1 : 1)), problems };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- adapters for the Mesh side
/** From the running service (`chats()` and `repHeads()`): the chain values come from the replicator's advertised heads, the rest from the list rows. */
export function meshViewFromService(svc: {
  chats(): Promise<Array<{ chatId: string; runtime: RuntimeKind; deleted: boolean; versions: Array<{ version: string; mine: boolean; lines: number; conversationLines: number; stored: 'here' | 'evicted' }> }>>;
  repHeads(): Promise<Array<{ version: string; lines: number; hash: string; conversationHash: string }>>;
}): MeshView {
  return {
    async chats() {
      const heads = new Map((await svc.repHeads()).map((h) => [h.version, h]));
      return (await svc.chats()).map((c) => ({
        chatId: c.chatId, runtime: c.runtime, deleted: c.deleted,
        versions: c.versions.map((v): MeshVersion => {
          const h = heads.get(v.version);
          // a version listed but with no advertised head yet (not copied here): its numbers stay 0 and it says so through `stored`/lines, never invented
          return { version: v.version, mine: v.mine, lines: v.lines, convLines: v.conversationLines, hash: h?.hash ?? '', convHash: h?.conversationHash ?? '', stored: v.stored };
        }),
      }));
    },
  };
}

/** From a store handle the caller owns (a store takes an exclusive lock, so this is for a store nothing else has open: a test, or a COPY of a device's folder). */
export function meshViewFromStore(store: { listVersions(): Promise<Array<{ version: Buffer; chatId: string | null; runtime: RuntimeKind | null; head: { lines: number; hash: string; conversationLines: number; conversationHash: string; evictedLines: number } | null; damaged: string | null }>> }): MeshView {
  return {
    async chats() {
      const by = new Map<string, { runtime?: RuntimeKind; versions: MeshVersion[] }>();
      for (const v of await store.listVersions()) {
        if (!v.chatId) continue;
        const e = by.get(v.chatId) ?? { runtime: v.runtime ?? undefined, versions: [] };
        e.versions.push({ version: v.version.toString('hex'), lines: v.head?.lines ?? 0, convLines: v.head?.conversationLines ?? 0, hash: v.head?.hash ?? '', convHash: v.head?.conversationHash ?? '', stored: (v.head?.evictedLines ?? 0) > 0 ? 'evicted' : 'here', ...(v.damaged ? { damaged: v.damaged } : {}) });
        by.set(v.chatId, e);
      }
      return [...by.entries()].map(([chatId, e]) => ({ chatId, runtime: e.runtime, versions: e.versions, deleted: false }));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- comparing devices
/** `files` = the original chat files; `mesh` = the Mesh store; `held` = everything today's sync keeps too (files plus the mirror). */
export type Lens = 'files' | 'mesh' | 'held';
/** `raw` = the strict byte chain; `conversation` = the chain over user and assistant lines only (the design's rule for "are these the same chat", 4.3 step 5). */
export type Basis = 'raw' | 'conversation';

interface Seen { source: 'files' | 'mirror' | 'mesh'; lines: number; key: string; unreadable: boolean; evicted?: boolean }

function seenOn(e: ChatEntry | undefined, lens: Lens, basis: Basis): Seen[] {
  if (!e) return [];
  const key = (c: { hash: string; convHash: string }): string => (basis === 'raw' ? c.hash : c.convHash);
  const out: Seen[] = [];
  if (lens === 'files' || lens === 'held') for (const c of e.files) out.push({ source: 'files', lines: c.lines, key: key(c), unreadable: !!c.unreadable });
  if (lens === 'held') {
    // a mirror copy that is byte-for-byte the file's copy is the same chat held in two places, not a second copy
    for (const c of e.mirror) if (!out.some((s) => s.key === key(c) && s.key !== '')) out.push({ source: 'mirror', lines: c.lines, key: key(c), unreadable: !!c.unreadable });
  }
  if (lens === 'mesh' && e.mesh && !e.mesh.deleted) for (const v of e.mesh.versions) out.push({ source: 'mesh', lines: v.lines, key: key(v), unreadable: !!v.damaged, evicted: v.stored === 'evicted' });
  return out;
}

export interface Comparison {
  lens: Lens; basis: Basis; devices: string[];
  /** Chats present exactly once, with the same content, on every device. */
  good: string[];
  /** Chats a device does not have at all (other devices do). */
  missing: Array<{ chatId: string; missingFrom: string[] }>;
  /** A device holds the same content twice (two files, or two Mesh versions that are identical). */
  duplicate: Array<{ chatId: string; device: string; copies: number }>;
  /** Every device that holds the chat holds it once, but the content differs (same id, different content). `sameLength` = the lengths agree, so it is not just one copy being shorter. */
  diverged: Array<{ chatId: string; lines: Record<string, number>; sameLength: boolean }>;
  /** A device holds two DIFFERENT contents of one chat: the Mesh shows this as "second versions" (design 2.7). */
  secondVersions: Array<{ chatId: string; device: string; versions: number }>;
  /** Copies that could not be read or are damaged, so a verdict about that chat is not trustworthy. */
  unreadable: Array<{ chatId: string; device: string }>;
  /** True only when every chat in the union is good and nothing is unreadable. */
  ok: boolean;
}

export function compareInventories(invs: Inventory[], o: { lens?: Lens; basis?: Basis } = {}): Comparison {
  const lens: Lens = o.lens ?? (invs.length > 0 && invs.every((i) => i.chats.some((c) => c.mesh)) ? 'mesh' : 'files');
  const basis: Basis = o.basis ?? 'raw';
  const devices = invs.map((i) => i.device);
  if (new Set(devices).size !== devices.length) throw new Error('two devices have the same label; give each a different one');
  const maps = invs.map((i) => new Map(i.chats.map((c) => [c.chatId, c])));
  const ids = new Set<string>(); for (const m of maps) for (const k of m.keys()) ids.add(k);
  const out: Comparison = { lens, basis, devices, good: [], missing: [], duplicate: [], diverged: [], secondVersions: [], unreadable: [], ok: false };
  for (const chatId of [...ids].sort()) {
    const per = maps.map((m) => seenOn(m.get(chatId), lens, basis));
    const holders = per.map((s, i) => (s.length > 0 ? i : -1)).filter((i) => i >= 0);
    // a chat that is known on a device only as a record, or a Mesh chat that was deleted, is "not held" on that device for this lens
    if (holders.length === 0) continue;
    let clean = true;
    const missingFrom = devices.filter((_d, i) => per[i].length === 0);
    if (missingFrom.length > 0) { out.missing.push({ chatId, missingFrom }); clean = false; }
    for (const i of holders) {
      const s = per[i];
      if (s.some((x) => x.unreadable)) { out.unreadable.push({ chatId, device: devices[i] }); clean = false; }
      const distinct = new Set(s.map((x) => x.key));
      if (s.length > 1 && distinct.size === 1) { out.duplicate.push({ chatId, device: devices[i], copies: s.length }); clean = false; }
      else if (distinct.size > 1) { out.secondVersions.push({ chatId, device: devices[i], versions: distinct.size }); clean = false; }
    }
    const singles = holders.filter((i) => new Set(per[i].map((x) => x.key)).size === 1 && !per[i].some((x) => x.unreadable));
    if (singles.length > 1 && singles.length === holders.length) {
      const keys = new Set(singles.map((i) => per[i][0].key));
      if (keys.size > 1) {
        const lines: Record<string, number> = {}; for (const i of singles) lines[devices[i]] = per[i][0].lines;
        out.diverged.push({ chatId, lines, sameLength: new Set(Object.values(lines)).size === 1 });
        clean = false;
      }
    }
    if (clean) out.good.push(chatId);
  }
  out.ok = out.missing.length + out.duplicate.length + out.diverged.length + out.secondVersions.length + out.unreadable.length === 0;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- plain summary
const n = (x: number, one: string, many = `${one}s`): string => `${x} ${x === 1 ? one : many}`;

/** A short plain summary of one device's inventory. */
export function summarizeInventory(inv: Inventory): string {
  const withFile = inv.chats.filter((c) => c.files.length > 0).length;
  const mirrorOnly = inv.chats.filter((c) => c.files.length === 0 && c.mirror.length > 0).length;
  const inMesh = inv.chats.filter((c) => c.mesh && !c.mesh.deleted).length;
  const twoFiles = inv.chats.filter((c) => c.files.length > 1).length;
  const lines = [`${inv.device}: ${n(inv.chats.length, 'chat')} known.`, `  ${n(withFile, 'chat')} as original files${twoFiles ? ` (${n(twoFiles, 'chat')} in two folders)` : ''}; ${n(mirrorOnly, 'chat')} only in today's sync copy; ${n(inMesh, 'chat')} in the Mesh.`];
  for (const p of inv.problems.slice(0, 5)) lines.push(`  note: ${p}`);
  return lines.join('\n');
}

/** A short plain summary of a comparison. */
export function summarizeComparison(c: Comparison): string {
  const lensWords = { files: 'original chat files', mesh: 'the Mesh', held: 'files and today\'s sync copy' }[c.lens];
  const total = c.good.length + new Set([...c.missing.map((x) => x.chatId), ...c.duplicate.map((x) => x.chatId), ...c.diverged.map((x) => x.chatId), ...c.secondVersions.map((x) => x.chatId), ...c.unreadable.map((x) => x.chatId)]).size;
  const head = c.ok ? `Every one of ${n(total, 'chat')} is on all ${c.devices.length} devices exactly once, with the same content (compared on ${lensWords}, ${c.basis} chain).` : `Not yet: ${c.good.length} of ${n(total, 'chat')} are on all ${c.devices.length} devices exactly once, with the same content (compared on ${lensWords}, ${c.basis} chain).`;
  const lines = [head];
  if (c.missing.length) lines.push(`  ${n(c.missing.length, 'chat')} missing from some device (first: ${c.missing[0].chatId} is not on ${c.missing[0].missingFrom.join(', ')}).`);
  if (c.duplicate.length) lines.push(`  ${n(c.duplicate.length, 'chat')} held twice on one device with identical content.`);
  if (c.diverged.length) lines.push(`  ${n(c.diverged.length, 'chat')} with the same id but different content on different devices (${c.diverged.filter((d) => !d.sameLength).length} of them differ in length, so one may only be shorter).`);
  if (c.secondVersions.length) lines.push(`  ${n(c.secondVersions.length, 'chat')} shown as "second versions" on a device.`);
  if (c.unreadable.length) lines.push(`  ${n(c.unreadable.length, 'chat')} with a copy that could not be read or is damaged.`);
  return lines.join('\n');
}

/** Warn once, loudly, that the comparison saw a folder it could not list: used by the command-line wrapper. */
export function reportInventoryProblems(inv: Inventory): void {
  for (const p of inv.problems) reportFailure({ what: `read part of ${inv.device}'s chat folders for the inventory: ${p}`, where: 'mesh.switchover.inventory' });
}
