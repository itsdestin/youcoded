// Stops waiting forever for a sent message's echo: a "pending" bubble is pinned at the bottom
// until Claude Code's record confirms it, which may never match.
//  1. SETTLE (SETTLE_BOUND_MS): the host's queue already named the recorded line
//     (`boundUuid`), so it was delivered: an ordinary message above its reply, no note (a
//     note would invite a duplicate "Send again").
//  2. GIVE UP (GIVE_UP_MS): no sign. "Not sure this was sent." and unpinned; still pending,
//     so a late echo confirms it.
// An idle chat records within seconds and a busy one moves the message to the queue strip.
import type { SessionChatState, TimelineEntry } from './chat-types';

export const SETTLE_BOUND_MS = 10_000;
export const GIVE_UP_MS = 30_000;
/** Pending bubbles sit near the end; keeps the periodic check cheap. */
const SCAN_TAIL = 60;

type UserEntry = Extract<TimelineEntry, { kind: 'user' }>;

/** Message ids due for a rule. `held`: a send still waiting for its chat to start, which nobody has been given yet. */
export function dueStaleSends(timeline: readonly TimelineEntry[], now: number, held?: string): string[] {
  const out: string[] = [];
  for (let i = timeline.length - 1; i >= 0 && i >= timeline.length - SCAN_TAIL; i--) {
    const e = timeline[i];
    if (e.kind !== 'user' || e.pending !== true || (held && e.sendId === held)) continue;
    const age = now - e.message.timestamp;
    if ((e.boundUuid && age >= SETTLE_BOUND_MS) || (!e.sendStale && age >= GIVE_UP_MS)) out.push(e.message.id);
  }
  return out;
}

/** SENDS_STALE. Null when unchanged. A give-up also stops a spinner only that send started; a
 *  settle leaves turn state alone. */
export function reduceSendsStale(session: SessionChatState, messageIds: readonly string[], now: number,
  spinnerWithNoTurn: (s: SessionChatState) => Partial<SessionChatState>): SessionChatState | null {
  const result = applyStaleSends(session, messageIds, now);
  if (!result) return null;
  return { ...session, timeline: result.timeline, ...(result.settledAny ? {} : spinnerWithNoTurn(session)) };
}

/** Null when nothing changed. `seenUuids` is updated in place, as elsewhere in the reducer. */
function applyStaleSends(session: SessionChatState, messageIds: readonly string[], now: number): { timeline: TimelineEntry[]; settledAny: boolean } | null {
  let timeline = session.timeline as TimelineEntry[];
  let changed = false;
  let settledAny = false;
  for (const id of messageIds) {
    const idx = timeline.findIndex(e => e.kind === 'user' && e.pending === true && e.message.id === id);
    if (idx < 0) continue;
    const entry = timeline[idx] as UserEntry;
    const age = now - entry.message.timestamp;
    if (entry.boundUuid && age >= SETTLE_BOUND_MS) {
      const uuid = entry.boundUuid;
      const rest = [...timeline.slice(0, idx), ...timeline.slice(idx + 1)];
      // The recorded copy is already on screen.
      if (rest.some(e => e.kind === 'user' && e.uuid === uuid)) { timeline = rest; changed = true; continue; }
      session.seenUuids.add(uuid); // a late echo must not draw a second copy
      const settled: TimelineEntry = { kind: 'user', message: entry.message, pending: false, uuid };
      timeline = insertSettled(rest, idx, settled, entry.sentAfterTurn);
      changed = true; settledAny = true;
      continue;
    }
    if (entry.sendStale || age < GIVE_UP_MS) continue;
    // No note for refused, dismissed, buttonless or delivered bubbles, or a slash command
    // (often no echo by design; "Send again" would run it twice).
    const quiet = entry.sendNote || entry.sendRefused || entry.sendNoteDismissed || entry.sendAccepted || !entry.sendId || entry.message.content.trimStart().startsWith('/');
    const note = quiet ? {} : { sendNote: 'unsure' as const };
    const updated: UserEntry = { ...entry, ...note, sendStale: true };
    timeline = timeline.slice(); timeline[idx] = updated;
    changed = true;
  }
  return changed ? { timeline, settledAny } : null;
}

/** A settled bubble goes right after the reply it was drawn after (`sentAfterTurn`), by id,
 *  never clock; with no record it stays put. */
function insertSettled(timeline: TimelineEntry[], at: number, entry: TimelineEntry, after: string | undefined): TimelineEntry[] {
  let place = at;
  if (after === '') {
    const first = timeline.findIndex(e => e.kind === 'assistant-turn');
    if (first >= 0 && first < at) place = first;
  } else if (after !== undefined) {
    const anchor = timeline.findIndex(e => e.kind === 'assistant-turn' && e.turnId === after);
    if (anchor >= 0 && anchor < at) place = anchor + 1;
  }
  return [...timeline.slice(0, place), entry, ...timeline.slice(place)];
}
