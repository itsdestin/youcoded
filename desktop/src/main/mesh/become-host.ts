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
import type { Fs } from './store/fsio';
import { scanChain } from './switchover/chainscan';
import { defaultProjectFolder, findChatFile, placeTranscript, PlacementRefused, splitChatId, type ChatRootLike } from './transcript-place';

const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const BATCH = 2000;

export interface BecomeHostDeps {
  /** The door the transcript is written through (a fault-injecting one in a crash test). */
  fs: Fs;
  self: Buffer;
  hostChange: { decision(chat: string): Promise<Decision & DecisionTools> };
  ctl: { entries(chat: string): Promise<ParsedEntry[]> };
  rep: Pick<Replicator, 'versions' | 'describe' | 'localId' | 'createVersion'>;
  store: Pick<ChatStore, 'head' | 'hashAt' | 'read' | 'summary'>;
  /** The chat folders of the app on this device (the same list the chat feed reads). */
  roots: ChatRootLike[];
  /** Where a chat's file goes when it has none here: the project folder name. Default: the runtime's own rule applied to the project the chat was started in. Null: not known. */
  folderFor?: (chat: string, cwd: string | null) => string | null;
  /** True while the app has this chat open on this device (a file must not be replaced under a running session). */
  inUse?: (chat: string) => boolean;
}

export type BecomeHostResult =
  | { outcome: 'placed'; file: string; lines: number; version: string; child: boolean }
  | { outcome: 'already-placed'; file: string; version: string | null }
  /** This device already has the chat's file (it continued the chat itself, or holds work that is not a copy of the chat): nothing is touched, the chat feed hosts that file as it always did. */
  | { outcome: 'kept-own-file'; file: string; why: 'reaches-takeover-point' | 'differs' }
  | { outcome: 'not-host-by-takeover' }
  | { outcome: 'nothing-to-place'; why: 'no-lines-at-takeover-point' }
  /** Not possible yet; named. Looked at again by the service. */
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

  // the copies of this chat this device holds, and which of them carry the takeover point
  const copies: Array<{ wire: Buffer; local: Buffer; writer: string; parent: Buffer | null; token: string | null; lines: number }> = [];
  for (const wire of d.rep.versions()) {
    const desc = d.rep.describe(wire);
    if (!desc || desc.chatId !== chat) continue;
    let local: Buffer; try { local = await d.rep.localId(wire); } catch { continue; /* benign: announced but not set up here yet: it holds nothing to read */ }
    copies.push({ wire, local, writer: toHex(desc.writer), parent: desc.parent, token: desc.token, lines: (await d.store.head(local)).lines });
  }
  const hasPoint = async (c: { local: Buffer; lines: number }): Promise<boolean> => c.lines >= atLines && (atLines === 0 ? true : (await d.store.hashAt(c.local, 0, atLines)) === atHash);
  const matching: typeof copies = []; for (const c of copies) if (await hasPoint(c)) matching.push(c);
  const own = matching.find((c) => c.writer === self);
  const theirs = matching.find((c) => c.writer !== self);
  if (atLines === 0 && !own) return { outcome: 'nothing-to-place', why: 'no-lines-at-takeover-point' };

  // the file the app already has for this chat, and how it relates to the takeover point
  const existing = await findChatFile(d.fs, d.roots, chat);
  if (existing) {
    const probe = await scanChain(existing, chat, { stopAtLine: atLines });
    if (probe.lines >= atLines && (atLines === 0 || probe.atStop === atHash)) {
      // WHY not touched: this device already carries the chat past the takeover point (or equal to it): its file is the host's working file
      if (own && own.lines === probe.lines && own.token === token) return { outcome: 'already-placed', file: existing, version: toHex(own.wire) };
      return { outcome: 'kept-own-file', file: existing, why: 'reaches-takeover-point' };
    }
    // a SHORTER file is replaced only when every line of it is the start of the chat as this device holds it (proved by the chain value); anything else is work the store does not have
    const src = own ?? theirs;
    const prefixOfChat = !!src && src.lines >= probe.lines && (probe.lines === 0 || (await d.store.hashAt(src.local, 0, probe.lines)) === probe.hash);
    if (!prefixOfChat) return { outcome: 'kept-own-file', file: existing, why: 'differs' };
    if (d.inUse?.(chat)) return { outcome: 'waiting', why: 'the chat is open on this device; its older file is not replaced under it' };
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

  // where the file goes: beside the old one when there is one, else the project folder the runtime would use
  let dest = existing;
  if (!dest) {
    const root = d.roots.find((r) => r.runtime === parts.runtime);
    if (!root) return { outcome: 'waiting', why: 'this device has no folder for this kind of chat' };
    const cwd = (await d.store.summary(src.local)).cwd;
    const folder = (d.folderFor ?? ((_c, w) => defaultProjectFolder(parts.runtime, w)))(chat, cwd);
    if (!folder || folder.includes('/') || folder.includes('\\') || folder === '..' || folder === '.') return { outcome: 'waiting', why: 'the project folder of this chat is not known on this device' };
    dest = nodePath.join(root.dir, folder, `${parts.id}.jsonl`);
  }
  const total = src.lines; const local = src.local;
  // when an older file is being REPLACED, the proof is taken again right before the swap: unchanged (same lines, same chain value) and not open in a session
  const proved = existing ? await scanChain(existing, chat) : null;
  const guard = proved ? async (): Promise<string | null> => {
    if (d.inUse?.(chat)) return 'the chat was opened on this device while its older file was being replaced';
    const now = await scanChain(existing as string, chat);
    return now.lines === proved.lines && now.hash === proved.hash && now.torn === proved.torn ? null : 'the older file changed while it was being replaced';
  } : undefined;
  try { await placeTranscript(d.fs, dest, async (write) => {
    for (let from = 0; from < total; from += BATCH) {
      const got = await d.store.read(local, 0, from, Math.min(total, from + BATCH));
      if (got === 'evicted') throw new Error('the chat lines are not on this device (evicted)');
      await write(Buffer.concat(got));
    }
  }, guard); } catch (e) { if (e instanceof PlacementRefused) return { outcome: 'waiting', why: e.why }; throw e; }
  return { outcome: 'placed', file: dest, lines: total, version: toHex(src.wire), child: createdChild || src.parent !== null };
}
