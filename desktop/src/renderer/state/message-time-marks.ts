// Which messages keep their time on a phone.
//
// On a phone only the newest message and the first after a break show their time; a tap shows
// the others. The computer shows them all.
import type { AssistantTurn, TimelineEntry } from './chat-types';
import { timelineEntryKey } from './first-draw-plan';

/** A pause this long makes the next message keep its time. */
export const TIME_BREAK_MS = 30 * 60 * 1000;

function timeOf(entry: TimelineEntry, turns: ReadonlyMap<string, AssistantTurn>): number | undefined {
  if (entry.kind === 'user') return entry.message.timestamp;
  if (entry.kind === 'assistant-turn') return turns.get(entry.turnId)?.timestamp;
  return undefined;
}

function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

/** The keys (timelineEntryKey) of the messages whose time stays visible on a phone. */
export function messageTimeMarks(timeline: readonly TimelineEntry[], turns: ReadonlyMap<string, AssistantTurn>): Set<string> {
  const keep = new Set<string>();
  let prev: number | undefined;
  let lastKey: string | null = null;
  for (const entry of timeline) {
    const t = timeOf(entry, turns);
    if (t === undefined) continue;
    const key = timelineEntryKey(entry);
    if (key === null) continue;
    if (prev === undefined || t - prev >= TIME_BREAK_MS || !sameDay(prev, t)) keep.add(key);
    prev = t;
    lastKey = key;
  }
  if (lastKey !== null) keep.add(lastKey);
  return keep;
}
