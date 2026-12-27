import { access } from 'node:fs/promises';
// "Continue here", the data half (design 5.4 "Becoming host"): after this device took a chat over, give it a session the app's own runtime can resume, and make the lines it
// writes from then on part of the mesh as THIS device's lines of the same chat.
//
// WHAT ALREADY EXISTED AND IS REUSED (nothing parallel is invented):
//   * the control log's `takeover` entry (host-change.ts) names the takeover point: how many lines, and their chain value;
//   * the replicator's takeover child (`createVersion` with a parent, a fork line and the token `<this device>:<takeover entry id>`; replicator/forks.ts): the store forks the parent's first
//     N lines into a NEW version locally (no bytes travel) and this device is its only writer; the old host's version is untouched and stays the kept other ending;
//   * the chat feed (chat-feed.ts) copies a chat FILE's new lines into the version it is told to write (`hostedVersion`), so the lines the runtime writes into the file reach the mesh;
//   * the rollback export's way of writing a whole transcript (transcript-place.ts: new file, fsync, one rename).
// WHAT THIS ADDS: choosing the source, creating the child, and writing the file where the runtime reads it.
//
// THE RULES (all of them "never lose a line"):
//   * Work the file already holds is NEVER overwritten. A file that already reaches the takeover point (this device continued the chat on its own) is kept as it is; a file that is
//     not a proven prefix of the chat is kept as it is and named. Only a file that is a strict prefix of the chat's history (an older copy: every line of it is in the new file) is replaced.
//   * The chat carries on from the takeover point, the last finished reply: the old host's unfinished tail is not copied (it is the old host's tail, handled by the control log's rules).
//   * Safe to run again after a kill at any step (`becomeHost` is idempotent): the host entry in the control log is the intent; the child version exists or does not; the file is placed whole or not at all.
import type { StoredCopy } from './entry-copy';
import * as nodePath from 'node:path';
import type { Replicator } from './replicator';
import type { ChatStore } from './store';
import type { ParsedEntry, Decision, DecisionTools } from './control';
import type { TakeoverBody } from './control/entries';
import { deriveForkId } from './store/fork';
import { mkdirDurable, writeFileAtomic, type Fs } from './store/fsio';
import { createHash, randomUUID } from 'node:crypto';
import { scanChain } from './switchover/chainscan';
import { defaultProjectFolder, findChatFile, isWritable, placeTranscript, PlacementRefused, splitChatId, type ChatRootLike } from './transcript-place';

const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const BATCH = 2000;

export interface BecomeHostDeps {
  /** The door the transcript is written through (a fault-injecting one in a crash test). */
  fs: Fs;
  self: Buffer;
  hostChange: { decision(chat: string): Promise<Decision & DecisionTools>; named(chat: string, entryId: string): Promise<(StoredCopy & { wire: Buffer }) | undefined> };
  ctl: { entries(chat: string): Promise<ParsedEntry[]> };
  rep: Pick<Replicator, 'versions' | 'describe' | 'localId' | 'createVersion'>;
  store: Pick<ChatStore, 'head' | 'hashAt' | 'read' | 'summary' | 'replyEnds'>;
  /** The chat folders of the app on this device (the same list the chat feed reads). */
  roots: ChatRootLike[];
  /** This device's folder for a project folder the lines record: a runtime only looks for a chat's file under the folder it runs in. */
  localFolder?: (recorded: string) => Promise<string>;
  /** Where a chat's file goes when it has none here: the project folder name. Default: the runtime's own rule applied to the project the chat was started in. Null: not known. */
  folderFor?: (chat: string, cwd: string | null) => string | null;
  /** `<mesh>/placed`: one small journal per takeover whose transcript was placed BESIDE an older file under a fresh session id (see `placeBeside`). Created on first use only. Absent: such a case is only named, as before. */
  aliasDir?: string;
  /** Called as soon as a placement BESIDE an older file is durably begun (its journal is on disk), BEFORE anything else is done for it: the service binds the chat to the new file so the chat feed never reads the older file as this chat's file. */
  onBound?: (j: { chat: string; dest: string; takeover: string; at: number }) => void;
  /** A new session id (test seam; default: a random UUID). */
  newId?: () => string;
  now?: () => number;
  /** True while the app has this chat open on this device (a file must not be replaced under a running session). */
  inUse?: (chat: string) => boolean;
  replyRunning?: (chat: string) => boolean;
  /** A person pressed "Continue here" for this chat. */
  pressed?: boolean;
  /** The file the app writes this chat into now, when it follows one (a restarted session writes a fresh file). */
  working?: (chat: string) => string | null;
}

/** The transcript was put beside an older file under a fresh session id: the app resumes THAT file; the older one is left exactly as it was. */
export interface BesideInfo {
  sessionId: string; keptFile: string;
  /** Always true: the placed file's NAME is the fresh `sessionId`, while the lines inside it still name `lineSessionId` (the bytes are the chat's own, not rewritten). Whether the assistant resumes a file whose name and inner id differ is not yet proven, so the caller is told plainly. */
  nameDiffersFromLines: true;
  /** The session id written inside the lines (the chat's own id). */
  lineSessionId: string;
}
/** The `beside` report for a placement: the chat id is `<runtime>:<session id inside the lines>`. */
const besideOf = (chat: string, j: { newId: string; keptFile: string }): BesideInfo => ({ sessionId: j.newId, keptFile: j.keptFile, nameDiffersFromLines: true, lineSessionId: chat.slice(chat.indexOf(':') + 1) });
export interface AliasJournal { v: 1; chat: string; takeover: string; newId: string; dest: string; keptFile: string; stage: 'begun' | 'placed'; at: number }
const hash16 = (x: string): string => createHash('sha256').update(x).digest('hex').slice(0, 40);
const aliasPath = (d: BecomeHostDeps, chat: string, takeover: string): string => nodePath.join(d.aliasDir as string, `${hash16(`${chat}|${takeover}`)}.json`);
function parseAlias(raw: Buffer | null): AliasJournal | null {
  if (!raw) return null;
  try { const j = JSON.parse(raw.toString('utf8')) as AliasJournal; return j.v === 1 && typeof j.chat === 'string' && typeof j.newId === 'string' && typeof j.dest === 'string' && (j.stage === 'begun' || j.stage === 'placed') ? j : null; }
  catch { return null; /* benign: a damaged journal is treated as absent; the placement is then simply made again under a fresh id (nothing was bound to it before it was complete) */ }
}
/** Every alias journal under `dir` (read at start so the feed knows which file a chat is bound to). */
export async function loadAliases(fs: Fs, dir: string): Promise<AliasJournal[]> {
  const out: AliasJournal[] = [];
  for (const name of await fs.readdir(dir)) { if (!/^[0-9a-f]{40}\.json$/.test(name)) continue; const j = parseAlias(await fs.readFile(nodePath.join(dir, name))); if (j) out.push(j); }
  return out;
}

/** WHY (run 12): the file Claude Code actually writes after a resume is a NEW file; the chat is bound to it (service.adoptSessionFile). Remembered here, beside the placement journals, so a restart still follows that file. */
export interface AdoptedFile { v: 1; chat: string; file: string; at: number; /** the takeover it was adopted under */ under?: string }
const adoptPath = (dir: string, chat: string): string => nodePath.join(dir, `adopted-${hash16(chat)}.json`);
/** A resumed session named its new file and the check that it really is that chat's has not finished. */
export interface PendingFile extends AdoptedFile { from: string }
const pendingPath = (dir: string, file: string): string => nodePath.join(dir, `pending-${hash16(file)}.json`);
export async function savePending(fs: Fs, dir: string, p: PendingFile): Promise<void> { await mkdirDurable(fs, dir); await writeFileAtomic(fs, pendingPath(dir, p.file), Buffer.from(JSON.stringify(p))); }
export async function dropPending(fs: Fs, dir: string, file: string): Promise<void> { await fs.unlink(pendingPath(dir, file)).catch(() => undefined /* benign: already gone */); }
export async function loadPending(fs: Fs, dir: string): Promise<PendingFile[]> {
  const out: PendingFile[] = [];
  let names: string[] = []; try { names = await fs.readdir(dir); } catch { return out; /* benign: no placed folder yet, so nothing is pending */ }
  for (const n of names) {
    if (!/^pending-[0-9a-f]{40}\.json$/.test(n)) continue;
    try { const j = JSON.parse((await fs.readFile(nodePath.join(dir, n)))?.toString('utf8') ?? 'null') as PendingFile | null; if (j && j.v === 1 && typeof j.chat === 'string' && typeof j.file === 'string' && typeof j.from === 'string' && typeof j.at === 'number') out.push(j); }
    catch { /* benign: a damaged note is treated as absent */ }
  }
  return out.sort((a, b) => a.at - b.at);
}
export async function saveAdoption(fs: Fs, dir: string, a: AdoptedFile): Promise<void> { await mkdirDurable(fs, dir); await writeFileAtomic(fs, adoptPath(dir, a.chat), Buffer.from(JSON.stringify(a))); }
export async function loadAdoptions(fs: Fs, dir: string): Promise<AdoptedFile[]> {
  const out: AdoptedFile[] = [];
  let names: string[] = []; try { names = await fs.readdir(dir); } catch { return out; /* benign: no placed folder yet, so nothing was adopted */ }
  for (const n of names) {
    if (!/^adopted-[0-9a-f]{40}\.json$/.test(n)) continue;
    try { const j = JSON.parse((await fs.readFile(nodePath.join(dir, n)))?.toString('utf8') ?? 'null') as AdoptedFile | null; if (j && j.v === 1 && typeof j.chat === 'string' && typeof j.file === 'string' && typeof j.at === 'number') out.push(j); }
    catch { /* benign: a damaged note is treated as absent; the next session start adopts the file again */ }
  }
  return out;
}

export type BecomeHostResult =
  | { outcome: 'placed'; file: string; lines: number; version: string; child: boolean; beside?: BesideInfo; /** the record was replaced under a session still open on the older one */ staleSession?: true }
  | { outcome: 'already-placed'; file: string; version: string | null; beside?: BesideInfo }
  /** This device already has the chat's file (it continued the chat itself, or holds work that is not a copy of the chat): nothing is touched, the chat feed hosts that file as it always did. */
  | { outcome: 'kept-own-file'; file: string; why: 'reaches-takeover-point' | 'differs' }
  | { outcome: 'not-host-by-takeover' }
  /** Not possible yet; named. Looked at again by the service. */
  /** The chat has not one line: there is no transcript to put anywhere, and a session started here is the chat. */
  | { outcome: 'nothing-said' }
  | { outcome: 'waiting'; why: string };

export async function becomeHost(d: BecomeHostDeps, chat: string): Promise<BecomeHostResult> {
  const self = toHex(d.self);
  const parts = splitChatId(chat);
  if (!parts) return { outcome: 'waiting', why: 'the chat id is not a name the app can store as a file' };
  const dec = await d.hostChange.decision(chat);
  const mv = dec.versions[dec.main];
  if (!mv || mv.deleted || mv.host !== self || !mv.hostEntry) return { outcome: 'not-host-by-takeover' };
  const T = (await d.ctl.entries(chat)).find((e) => e.idHex === mv.hostEntry);
  if (!T || T.body?.kind !== 'takeover' || (T.body as TakeoverBody).to !== self) return { outcome: 'not-host-by-takeover' };
  const { atLines, atHash } = T.body as TakeoverBody;
  const token = `${self}:${T.idHex}`;

  // the stored copy that is the line the takeover names (entry-copy.ts), when it is here: this device's own, or the previous host's
  const line = await d.hostChange.named(chat, T.idHex);
  const own = line?.writer === self ? line : undefined;
  const theirs = own ? undefined : line;

  // a placement BESIDE an older file that an earlier pass began or finished for THIS takeover is carried on first (its journal says which fresh id and where): the older file is never looked at again
  const prior = d.aliasDir ? parseAlias(await d.fs.readFile(aliasPath(d, chat, T.idHex))) : null;

  // the file the app already has for this chat, and how it relates to the takeover point
  // WHY the followed file first: the file named by the chat's own id can be an older one the session no longer writes, and
  // taking it for the chat left the running chat "still arriving" for good
  const working = d.working?.(chat);
  const existing = prior ? prior.keptFile : working && await access(working).then(() => true, () => false /* benign: gone: the chat's own file is looked for */) ? working : await findChatFile(d.fs, d.roots, chat);
  let mode: 'none' | 'replace' | 'beside' = 'none';
  const inUse = !!d.inUse?.(chat);
  // WHY a built-in chat's record is replaced UNDER its open session on a press: it cannot be placed under another name, and waiting for the session to close left the chat running nowhere. The window
  // restarts the chat straight after, which ends that session first; until then it takes no message (`staleSession`).
  const swapOpen = inUse && !!d.pressed && parts.runtime !== 'claude-code' && !d.replyRunning?.(chat);
  if (prior) mode = 'beside';
  else if (existing) {
    const probe = await scanChain(existing, chat, { stopAtLine: atLines });
    if (probe.lines >= atLines && probe.atStop === atHash) {
      // WHY not touched: this device already carries the chat past the takeover point (or equal to it): its file is the host's working file
      if (own && own.lines === probe.lines && own.token === token) return { outcome: 'already-placed', file: existing, version: toHex(own.wire) };
      return { outcome: 'kept-own-file', file: existing, why: 'reaches-takeover-point' };
    }
    // A SHORTER file is replaced only when every line of it is the start of the chat as this device holds it (proved by the chain value), it ends on a whole line and this device may write to it.
    // WHY anything else goes BESIDE it: a file that differs (for example it holds a trailing line of an earlier reply that the chain after the takeover point does not contain, which is what a chat that came back to
    // this device looks like), is read-only or ends in a torn line is not this device's to change; "Continue here" must still resume the chat as it stands at the takeover point, so the transcript is placed next to it.
    const src0 = own ?? theirs;
    const prefixOfChat = !!src0 && src0.lines >= probe.lines && (probe.lines === 0 || (await d.store.hashAt(src0.local, 0, probe.lines)) === probe.hash);
    if (prefixOfChat && probe.torn === 0 && (await isWritable(existing))) {
      // WHY beside on a "Continue here" (the window then restarts the chat in the new file): waiting for an open session to close would
      // answer every press with "still arriving"
      if (!inUse || swapOpen) mode = 'replace';
      else if (d.aliasDir && d.pressed && parts.runtime === 'claude-code') mode = 'beside';
      else return { outcome: 'waiting', why: 'the chat is open on this device; its older file is not replaced under it' };
    } else if (d.aliasDir && parts.runtime === 'claude-code') mode = 'beside';
    else if (d.aliasDir) {
      // WHY replaced, not placed beside: these records name their chat in the first line, so under any other file name they cannot be read at all. The older file is kept aside first.
      if (inUse && !swapOpen) return { outcome: 'waiting', why: 'the chat is open on this device; its older file is not replaced under it' };
      if (!(await isWritable(existing))) return { outcome: 'waiting', why: 'this device may not write to its older file of this chat' };
      const keep = nodePath.join(nodePath.dirname(d.aliasDir), 'replaced');
      await mkdirDurable(d.fs, keep);
      const older = await d.fs.readFile(existing);
      if (older) await writeFileAtomic(d.fs, nodePath.join(keep, `${parts.id}.${T.idHex.slice(0, 16)}.jsonl`), older);
      mode = 'replace';
    } else return { outcome: 'kept-own-file', file: existing, why: 'differs' };
  }

  // WHY the journal of a placement BESIDE an older file is written FIRST, before the new version or the file exist: from the moment this device has a version for the takeover, the chat feed would bind it to whatever
  // file it finds for the chat (the older, different one) and start new generations. With the journal durable first, a restart finds the binding before the feed reads anything, and a kill before it leaves nothing bound.
  let bound = prior;
  if (mode === 'beside') {
    if (!bound) {
      const keptFile = existing as string; const newId = (d.newId ?? randomUUID)();
      bound = { v: 1, chat, takeover: T.idHex, newId, dest: nodePath.join(nodePath.dirname(keptFile), `${newId}.jsonl`), keptFile, stage: 'begun', at: (d.now ?? Date.now)() };
      await mkdirDurable(d.fs, d.aliasDir as string);
      await writeFileAtomic(d.fs, aliasPath(d, chat, T.idHex), Buffer.from(JSON.stringify(bound)));
    }
    d.onBound?.({ chat, dest: bound.dest, takeover: T.idHex, at: bound.at });
  }

  // the source of the file: this device's own copy when it already holds the point (it may hold more), otherwise the takeover child forked from the previous host's copy
  let src = own; let createdChild = false;
  if (!src) {
    if (!theirs && atLines === 0 && !existing) return { outcome: 'nothing-said' };
    if (!theirs) return { outcome: 'waiting', why: 'the chat lines up to the takeover point are not on this device yet' };
    const desc = d.rep.describe(theirs.wire)!;
    const child = deriveForkId(theirs.wire, atLines, atHash, token);
    if (!d.rep.describe(child)) {
      await d.rep.createVersion({ version: child, chatId: chat, runtime: desc.runtime, parent: theirs.wire, forkLine: atLines, forkHash: Buffer.from(atHash, 'hex'), token, nonce: null });
      createdChild = true;
    }
    let local: Buffer; try { local = await d.rep.localId(child); } catch (e) { return { outcome: 'waiting', why: `the new version is not ready yet (${e instanceof Error ? e.message : 'unknown'})` }; }
    const h = await d.store.head(local);
    if (h.lines < atLines || (await d.store.hashAt(local, 0, atLines)) !== atHash) return { outcome: 'waiting', why: 'the new version does not hold the takeover point yet' };
    src = { wire: child, local, id: toHex(child), writer: self, token, generation: 0, lines: h.lines, hash: h.hash };
  }
  const total = src.lines; const local = src.local;
  const feed = async (write: (b: Buffer) => Promise<void>): Promise<void> => {
    for (let from = 0; from < total; from += BATCH) {
      const got = await d.store.read(local, 0, from, Math.min(total, from + BATCH));
      if (got === 'evicted') throw new Error('the chat lines are not on this device (evicted)');
      await write(Buffer.concat(got));
    }
  };

  // WHY never 'waiting': no line carries a project folder, so it would wait for good, and the session open here would take nothing (no empty file either: Claude Code refuses an id that already has one)
  if (total === 0 && !existing) return { outcome: 'nothing-said' };

  if (mode === 'beside') {
    const j = bound as AliasJournal;
    if (j.stage === 'placed' && (await d.fs.exists(j.dest))) return { outcome: 'already-placed', file: j.dest, version: toHex(src.wire), beside: besideOf(chat, j) };
    // WHY the bytes are the chat's own, not rewritten: the mesh store holds exactly these lines, and the chat feed binds this file to this device's version of the chat by comparing bytes line for line; a copy with another
    // session id inside would be a different byte history (shown as a second version on every device). The file NAME is the fresh session id.
    if (!(await d.fs.exists(j.dest))) await placeTranscript(d.fs, j.dest, feed);
    if (j.stage !== 'placed') await writeFileAtomic(d.fs, aliasPath(d, chat, T.idHex), Buffer.from(JSON.stringify({ ...j, stage: 'placed' })));
    return { outcome: 'placed', file: j.dest, lines: total, version: toHex(src.wire), child: createdChild || !!d.rep.describe(src.wire)?.parent, beside: besideOf(chat, j) };
  }

  // where the file goes: the old file's place when there is one, else the project folder the runtime would use
  let dest = existing;
  if (!dest) {
    const root = d.roots.find((r) => r.runtime === parts.runtime);
    if (!root) return { outcome: 'waiting', why: 'this device has no folder for this kind of chat' };
    const recorded = (await d.store.summary(src.local)).cwd;
    const cwd = recorded && d.localFolder ? await d.localFolder(recorded) : recorded;
    const folder = (d.folderFor ?? ((_c, w) => defaultProjectFolder(parts.runtime, w)))(chat, cwd);
    if (!folder || folder.includes('/') || folder.includes('\\') || folder === '..' || folder === '.') return { outcome: 'waiting', why: 'the project folder of this chat is not known on this device' };
    dest = nodePath.join(root.dir, folder, `${parts.id}.jsonl`);
  }
  // when an older file is being REPLACED, the proof is taken again right before the swap: unchanged (same lines, same chain value) and not open in a session
  const proved = existing ? await scanChain(existing, chat) : null;
  const guard = proved ? async (): Promise<string | null> => {
    if (!swapOpen && d.inUse?.(chat)) return 'the chat was opened on this device while its older file was being replaced';
    const now = await scanChain(existing as string, chat);
    return now.lines === proved.lines && now.hash === proved.hash && now.torn === proved.torn ? null : 'the older file changed while it was being replaced';
  } : undefined;
  try { await placeTranscript(d.fs, dest, feed, guard); } catch (e) { if (e instanceof PlacementRefused) return { outcome: 'waiting', why: e.why }; throw e; }
  return { outcome: 'placed', file: dest, lines: total, version: toHex(src.wire), child: createdChild || !!d.rep.describe(src.wire)?.parent, ...(swapOpen && existing ? { staleSession: true as const } : {}) };
}
