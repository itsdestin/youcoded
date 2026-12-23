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
import * as nodePath from 'node:path';
import type { Replicator } from './replicator';
import type { ChatStore } from './store';
import type { ParsedEntry, Decision, DecisionTools } from './control';
import type { TakeoverBody } from './control/entries';
import { deriveForkId } from './store/fork';
import { mkdirDurable, writeFileAtomic, type Fs } from './store/fsio';
import { createHash, randomUUID } from 'node:crypto';
import { scanChain } from './switchover/chainscan';
import { pointToKeep } from './real-prompt';
import { defaultProjectFolder, findChatFile, isWritable, placeTranscript, PlacementRefused, splitChatId, type ChatRootLike } from './transcript-place';
import { type MeshChatKind } from '../../shared/mesh-chat-kind';

const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const BATCH = 2000;

export interface BecomeHostDeps {
  /** The door the transcript is written through (a fault-injecting one in a crash test). */
  fs: Fs;
  self: Buffer;
  hostChange: { decision(chat: string): Promise<Decision & DecisionTools> };
  ctl: { entries(chat: string): Promise<ParsedEntry[]> };
  rep: Pick<Replicator, 'versions' | 'describe' | 'localId' | 'createVersion'>;
  store: Pick<ChatStore, 'head' | 'hashAt' | 'read' | 'summary' | 'replyEnds'>;
  /** The chat folders of the app on this device (the same list the chat feed reads). */
  roots: ChatRootLike[];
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
  | { outcome: 'placed'; file: string; lines: number; version: string; child: boolean; beside?: BesideInfo }
  | { outcome: 'already-placed'; file: string; version: string | null; beside?: BesideInfo }
  /** This device already has the chat's file (it continued the chat itself, or holds work that is not a copy of the chat): nothing is touched, the chat feed hosts that file as it always did. */
  | { outcome: 'kept-own-file'; file: string; why: 'reaches-takeover-point' | 'differs' }
  | { outcome: 'not-host-by-takeover' }
  | { outcome: 'nothing-to-place'; why: 'no-lines-at-takeover-point' }
  /** Not possible yet; named. Looked at again by the service. */
  | { outcome: 'waiting'; why: string };

/** WHY (review): a saved takeover point is only for the takeover it was chosen for; once another entry has made someone else (or a later takeover) the host, or the chat is gone, it is dropped so the folder does not collect them. */
async function dropPoints(d: BecomeHostDeps, chat: string, keep: string | null): Promise<void> {
  if (!d.aliasDir) return;
  const prefix = `${hash16(chat)}-`;
  let names: string[] = [];
  try { names = await d.fs.readdir(d.aliasDir); } catch { return; /* benign: no placed folder yet, so no points */ }
  for (const n of names) if (n.startsWith(prefix) && n.endsWith('.point') && n !== keep) { try { await d.fs.unlink(nodePath.join(d.aliasDir, n)); } catch { /* benign: already gone */ } }
}

export async function becomeHost(d: BecomeHostDeps, chat: string): Promise<BecomeHostResult> {
  const self = toHex(d.self);
  const parts = splitChatId(chat);
  if (!parts) return { outcome: 'waiting', why: 'the chat id is not a name the app can store as a file' };
  const dec = await d.hostChange.decision(chat);
  const mv = dec.versions[dec.main];
  // WHY a saved point is dropped only on a SETTLED answer that names someone else (review M2): a decision that is pending (a restart, a roster reload) or a chat marked deleted must never cost the saved point, or the next pass could choose another one
  if (!mv || mv.deleted || mv.host !== self || !mv.hostEntry) { if (mv && !mv.deleted && !mv.pending && mv.host !== self && mv.host !== null) await dropPoints(d, chat, null); return { outcome: 'not-host-by-takeover' }; }
  const T = (await d.ctl.entries(chat)).find((e) => e.idHex === mv.hostEntry);
  if (!T || T.body?.kind !== 'takeover' || (T.body as TakeoverBody).to !== self) return { outcome: 'not-host-by-takeover' };
  let { atLines, atHash } = T.body as TakeoverBody;
  const token = `${self}:${T.idHex}`;
  if (!mv.pending) await dropPoints(d, chat, `${hash16(chat)}-${hash16(T.idHex)}.point`);

  // the copies of this chat this device holds, and which of them carry the takeover point
  const copies: Array<{ wire: Buffer; local: Buffer; writer: string; parent: Buffer | null; token: string | null; lines: number }> = [];
  for (const wire of d.rep.versions()) {
    const desc = d.rep.describe(wire);
    if (!desc || desc.chatId !== chat) continue;
    let local: Buffer; try { local = await d.rep.localId(wire); } catch { continue; /* benign: announced but not set up here yet: it holds nothing to read */ }
    copies.push({ wire, local, writer: toHex(desc.writer), parent: desc.parent, token: desc.token, lines: (await d.store.head(local)).lines });
  }
  // WHY (live run 12; reworked in review T3): entries signed by builds BEFORE the takeover rule was fixed can carry point 0 for a chat that had no finished reply, so nothing was ever placed and the chat could be opened nowhere.
  // Such an entry cannot be changed, so THIS device decides the point once, by today's rule, from the OLD HOST's copy (the writer of the entry the takeover names as its parent): the last confirmed reply end as of now, else the last real
  // user prompt. As of now (not "only while no reply has finished"): a reply that finished between signing and placing must not leave the chat unplaceable for ever. The choice is saved BEFORE the new version is made, so a restart (or a
  // failure right after the version was made) reuses it and never makes a second child for one takeover.
  // WHY the saved point is read even when this device already holds a copy of its own (review S2): after a failure between making the version and swapping the file, the next pass has a copy of its own but atLines is still 0, which would
  // judge an older, shorter file as already "reaching" the point and never extend it. A point saved for THIS takeover always wins; a new one is chosen only while this device holds nothing of its own.
  // WHY the child's own signed fork point wins once it exists (review M2): the saved file only bridges the time before the child was made; a lost or damaged file must not matter after that
  if (atLines === 0) {
    const mine = copies.find((c) => c.writer === self && c.token === token);
    const desc = mine ? d.rep.describe(mine.wire) : null;
    if (desc && typeof desc.forkLine === 'number' && desc.forkLine > 0 && desc.forkHash) { atLines = desc.forkLine; atHash = toHex(desc.forkHash); }
  }
  if (atLines === 0 && d.aliasDir) {
    const pointFile = nodePath.join(d.aliasDir, `${hash16(chat)}-${hash16(T.idHex)}.point`);
    let saved: { atLines: number; atHash: string } | null = null;
    try { const j = JSON.parse((await d.fs.readFile(pointFile))?.toString('utf8') ?? 'null') as { atLines?: unknown; atHash?: unknown } | null; if (j && Number.isSafeInteger(j.atLines) && (j.atLines as number) > 0 && typeof j.atHash === 'string') saved = { atLines: j.atLines as number, atHash: j.atHash }; } catch { saved = null; /* benign: a damaged note is treated as absent; the point is chosen again */ }
    // WHY "no child for THIS takeover", not "no copy of my own at all" (review): an older copy of this device from an earlier time as host has another token and says nothing about this takeover; the point is still to be chosen
    if (saved) { atLines = saved.atLines; atHash = saved.atHash; }
    else if (!copies.some((c) => c.writer === self && c.token === token)) {
      const parentEntries = (await d.ctl.entries(chat)).filter((e) => (T.body as TakeoverBody).parent.includes(e.idHex));
      const oldHosts = new Set(parentEntries.map((e) => (e.body?.kind === 'claim' ? (e.body as { host: string }).host : e.body?.kind === 'takeover' ? (e.body as TakeoverBody).to : '')).filter(Boolean));
      // WHY the copy that carries the parent entry's own token first (review S5): a device that was host, moved away and came back holds an older copy under the same writer too; the copy the entry made is the one the chat ran on
      const parentTokens = new Set(parentEntries.map((e) => `${e.body?.kind === 'claim' ? (e.body as { host: string }).host : (e.body as TakeoverBody).to}:${e.idHex}`));
      const donor = copies.filter((c) => oldHosts.has(c.writer) && c.lines > 0).sort((x, y) => Number(parentTokens.has(y.token ?? '')) - Number(parentTokens.has(x.token ?? '')) || y.lines - x.lines)[0];
      if (donor) {
        const n = await pointToKeep(d.store, donor.local, parts.runtime as MeshChatKind, { sealed: null, handed: null });
        const h = n > 0 ? await d.store.hashAt(donor.local, 0, n) : null;
        if (n > 0 && h) {
          await mkdirDurable(d.fs, d.aliasDir);
          await writeFileAtomic(d.fs, pointFile, Buffer.from(JSON.stringify({ atLines: n, atHash: h })));
          atLines = n; atHash = h;
        }
      }
    }
  }
  const hasPoint = async (c: { local: Buffer; lines: number }): Promise<boolean> => c.lines >= atLines && (atLines === 0 ? true : (await d.store.hashAt(c.local, 0, atLines)) === atHash);
  const matching: typeof copies = []; for (const c of copies) if (await hasPoint(c)) matching.push(c);
  const own = matching.find((c) => c.writer === self);
  const theirs = matching.find((c) => c.writer !== self);
  if (atLines === 0 && !own) return { outcome: 'nothing-to-place', why: 'no-lines-at-takeover-point' };

  // a placement BESIDE an older file that an earlier pass began or finished for THIS takeover is carried on first (its journal says which fresh id and where): the older file is never looked at again
  const prior = d.aliasDir ? parseAlias(await d.fs.readFile(aliasPath(d, chat, T.idHex))) : null;

  // the file the app already has for this chat, and how it relates to the takeover point
  const existing = prior ? prior.keptFile : await findChatFile(d.fs, d.roots, chat);
  let mode: 'none' | 'replace' | 'beside' = 'none';
  if (prior) mode = 'beside';
  else if (existing) {
    const probe = await scanChain(existing, chat, { stopAtLine: atLines });
    if (probe.lines >= atLines && (atLines === 0 || probe.atStop === atHash)) {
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
      if (d.inUse?.(chat)) return { outcome: 'waiting', why: 'the chat is open on this device; its older file is not replaced under it' };
      mode = 'replace';
    } else if (d.aliasDir) mode = 'beside';
    else return { outcome: 'kept-own-file', file: existing, why: 'differs' };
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
    if (!theirs) return { outcome: 'waiting', why: 'the chat lines up to the takeover point are not on this device yet' };
    const desc = d.rep.describe(theirs.wire)!;
    const child = deriveForkId(theirs.wire, atLines, atHash, token);
    if (!d.rep.describe(child)) {
      await d.rep.createVersion({ version: child, chatId: chat, runtime: desc.runtime, parent: theirs.wire, forkLine: atLines, forkHash: Buffer.from(atHash, 'hex'), token, nonce: null });
      createdChild = true;
    }
    let local: Buffer; try { local = await d.rep.localId(child); } catch (e) { return { outcome: 'waiting', why: `the new version is not ready yet (${e instanceof Error ? e.message : 'unknown'})` }; }
    const h = await d.store.head(local);
    if (h.lines < atLines || (atLines > 0 && (await d.store.hashAt(local, 0, atLines)) !== atHash)) return { outcome: 'waiting', why: 'the new version does not hold the takeover point yet' };
    src = { wire: child, local, writer: self, parent: theirs.wire, token, lines: h.lines };
  }
  const total = src.lines; const local = src.local;
  const feed = async (write: (b: Buffer) => Promise<void>): Promise<void> => {
    for (let from = 0; from < total; from += BATCH) {
      const got = await d.store.read(local, 0, from, Math.min(total, from + BATCH));
      if (got === 'evicted') throw new Error('the chat lines are not on this device (evicted)');
      await write(Buffer.concat(got));
    }
  };

  if (mode === 'beside') {
    const j = bound as AliasJournal;
    if (j.stage === 'placed' && (await d.fs.exists(j.dest))) return { outcome: 'already-placed', file: j.dest, version: toHex(src.wire), beside: besideOf(chat, j) };
    // WHY the bytes are the chat's own, not rewritten: the mesh store holds exactly these lines, and the chat feed binds this file to this device's version of the chat by comparing bytes line for line; a copy with another
    // session id inside would be a different byte history (shown as a second version on every device). The file NAME is the fresh session id.
    if (!(await d.fs.exists(j.dest))) await placeTranscript(d.fs, j.dest, feed);
    if (j.stage !== 'placed') await writeFileAtomic(d.fs, aliasPath(d, chat, T.idHex), Buffer.from(JSON.stringify({ ...j, stage: 'placed' })));
    return { outcome: 'placed', file: j.dest, lines: total, version: toHex(src.wire), child: createdChild || src.parent !== null, beside: besideOf(chat, j) };
  }

  // where the file goes: the old file's place when there is one, else the project folder the runtime would use
  let dest = existing;
  if (!dest) {
    const root = d.roots.find((r) => r.runtime === parts.runtime);
    if (!root) return { outcome: 'waiting', why: 'this device has no folder for this kind of chat' };
    const cwd = (await d.store.summary(src.local)).cwd;
    const folder = (d.folderFor ?? ((_c, w) => defaultProjectFolder(parts.runtime, w)))(chat, cwd);
    if (!folder || folder.includes('/') || folder.includes('\\') || folder === '..' || folder === '.') return { outcome: 'waiting', why: 'the project folder of this chat is not known on this device' };
    dest = nodePath.join(root.dir, folder, `${parts.id}.jsonl`);
  }
  // when an older file is being REPLACED, the proof is taken again right before the swap: unchanged (same lines, same chain value) and not open in a session
  const proved = existing ? await scanChain(existing, chat) : null;
  const guard = proved ? async (): Promise<string | null> => {
    if (d.inUse?.(chat)) return 'the chat was opened on this device while its older file was being replaced';
    const now = await scanChain(existing as string, chat);
    return now.lines === proved.lines && now.hash === proved.hash && now.torn === proved.torn ? null : 'the older file changed while it was being replaced';
  } : undefined;
  try { await placeTranscript(d.fs, dest, feed, guard); } catch (e) { if (e instanceof PlacementRefused) return { outcome: 'waiting', why: e.why }; throw e; }
  return { outcome: 'placed', file: dest, lines: total, version: toHex(src.wire), child: createdChild || src.parent !== null };
}
