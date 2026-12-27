// What a move leaves in the chat: one short note to the assistant, and a mark on the screen where it happened. Both are read from the takeover
// entries of the chat's running line; nothing is recorded for them.
import type { ParsedEntry } from './control/fold';
import { isRealUserPrompt } from './real-prompt';
import { wouldBeMissed } from './entry-copy';
import type { RuntimeKind } from './store/chain';

export interface Move { id: string; at: number; to: string; from: string; handOver: boolean; atLines: number }
export interface MoveMark { id: string; timestamp: number; /** the message it follows */ afterUuid: string; words: string }

/** The moves behind `hostEntry`, oldest first. A takeover that stays on its own device is not one. */
export function movesOf(entries: readonly ParsedEntry[], hostEntry: string | null): Move[] {
  const byId = new Map(entries.map((e) => [e.idHex, e]));
  const hostOf = (e: ParsedEntry | undefined): string | null => (e?.body?.kind === 'takeover' ? e.body.to : e?.body?.kind === 'claim' ? e.body.host : null);
  const out: Move[] = []; const seen = new Set<string>();
  for (let e = hostEntry ? byId.get(hostEntry) : undefined; e && e.body?.kind === 'takeover' && !seen.has(e.idHex);) {
    seen.add(e.idHex);
    const b = e.body; const parents = b.parent.map((p) => byId.get(p));
    const prev = parents.find((p) => hostOf(p) !== b.to) ?? parents[0];
    const from = hostOf(prev);
    if (from && from !== b.to) out.push({ id: e.idHex, at: e.entry.at, to: b.to, from, handOver: b.reason === 'hand-over', atLines: b.atLines });
    e = prev;
  }
  return out.reverse();
}

const NOTE_START = 'This chat has moved to';
export const noteWords = (m: Move, to: string, from: string, homeFolder = false): string =>
  `${NOTE_START} ${to}. It was running on ${from} until now.${m.handOver ? '' : ` Files that a reply which did not finish there had already changed stay changed there.`}${homeFolder ? ` It worked in ${from}'s home folder; those files are not here.` : ''}`;
export const markWords = (m: Move, to: string, from: string): string =>
  (m.handOver ? `Moved to ${to}` : `Continued on ${to}. If ${from} was mid-reply, files it changed stay changed.`);

/** Has anything been said since the move? Then the note went with it. (A note already written but not yet followed by words also counts.) */
export const noteGone = (runtime: RuntimeKind, sinceMove: readonly Buffer[]): boolean =>
  sinceMove.some((l) => isRealUserPrompt(runtime, l) || l.includes(NOTE_START));

/** The id of the last message, reply or tool line among `lines`, or null. */
export function lastMessageUuid(lines: readonly Buffer[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!wouldBeMissed(lines[i])) continue;
    try { const o = JSON.parse(lines[i].toString('utf8')) as { uuid?: unknown }; if (typeof o.uuid === 'string' && o.uuid) return o.uuid; } catch { /* benign: a line that cannot be read carries no id */ }
  }
  return null;
}
