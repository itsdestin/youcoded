import { createHash } from 'node:crypto';
import type { ChatRow } from './chat-read';
import type { VersionDescriptor } from './replicator/directory';

/**
 * Which chats are only the leftover placed copy of another chat (run 15: the Laptop's Resume list showed the moved chat four times).
 *
 * WHY an exact stamp and not a guess from the lines (review): a chat whose lines are the start of another's can be a real Claude Code fork (--fork-session, rewind) or an original that is
 * still running and has not grown yet; no heuristic on the text or the ids can tell those from a leftover. So the device that PLACED the file knows it (its placement journal), and when its
 * chat feed copies that file into the store it makes the copy's version with a nonce derived from "placed copy of chat X" (`placedNonce`). The nonce is part of the signed announcement, so
 * it replicates with the version, and any device can recompute it: a chat folds into X only when one of its versions carries exactly that nonce. Nothing else ever folds.
 */
const LABEL = 'youcoded-mesh/v1/placed-copy\0';
const PLACED_GENERATIONS = 16;
const HINT = 8;
const hintOf = (chat: string): Buffer => createHash('sha256').update(LABEL).update(chat).digest().subarray(0, HINT);
/**
 * The nonce of generation `gen` of the copy of `aliasChat` (the leftover file's own chat id) that was placed for `chat`.
 * WHY its first half depends on `chat` alone: the reader looks that half up, so it never tries every chat against every other (521 chats cost seconds of a frozen app at each screen refresh).
 */
export function placedNonce(chat: string, aliasChat: string, gen: number): Buffer {
  return Buffer.concat([hintOf(chat), createHash('sha256').update(LABEL).update(chat).update('\0').update(aliasChat).update(`\0${gen}`).digest().subarray(0, 16 - HINT)]);
}

/**
 * The chats of `rows` that fold into another row. `mustStay` names a chat that is never folded (running, hosted, named, pinned, tagged): answered by the caller from the control log.
 * Folded chats are hidden from the list only; nothing is deleted. The answer is the same on every device (it is computed from replicated announcements).
 */
export async function foldedChats(rows: readonly ChatRow[], describe: (wire: Buffer) => VersionDescriptor | null, mustStay: (chat: string) => Promise<boolean>): Promise<Set<string>> {
  const out = new Set<string>();
  const byHint = new Map(rows.map((r) => [hintOf(r.chatId).toString('hex'), r.chatId]));
  for (const r of rows) {
    if (r.deleted) continue;
    let into: string | null = null;
    for (const v of r.versions) {
      const nonce = describe(Buffer.from(v.version, 'hex'))?.nonce;
      const x = nonce ? byHint.get(nonce.subarray(0, HINT).toString('hex')) : undefined;
      if (!nonce || !x || x === r.chatId) continue;
      for (let g = 0; g < PLACED_GENERATIONS && !into; g++) if (nonce.equals(placedNonce(x, r.chatId, g))) into = x;
      if (into) break;
    }
    if (into && !(await mustStay(r.chatId))) out.add(r.chatId);
  }
  return out;
}
