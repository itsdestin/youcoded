import type { ChatAction, TimelineEntry } from './chat-types';

type PendingSendAction = Extract<ChatAction, { type: 'SEND_NOTE' | 'SEND_TRANSPORT' }>;

export function updatePendingSendEntry(timeline: TimelineEntry[], action: PendingSendAction): TimelineEntry[] | null {
  const index = timeline.findIndex(entry => entry.kind === 'user' && entry.pending === true && entry.sendId === action.sendId);
  if (index < 0) return null;
  const entry = timeline[index] as Extract<TimelineEntry, { kind: 'user' }>;
  let updated: typeof entry;
  if (action.type === 'SEND_TRANSPORT') {
    // Only definite pre-dispatch unavailability moves a direct send to PTY Enter recovery.
    if (entry.sendTransport === action.transport) return null;
    updated = { ...entry, sendTransport: action.transport };
  } else if (action.accepted && !entry.sendRefused) {
    // taken after all, and a line with its words arrived while it was on its way: that line is it
    if (entry.echoed) return timeline.filter((_, i) => i !== index);
    if (entry.sendAccepted) return null;
    const { sendNote: _was, ...rest } = entry;
    updated = { ...rest, sendAccepted: true };
  } else {
    if (action.note === 'unsure' && entry.sendAccepted) return null;
    if ((entry.sendNote ?? null) === action.note || (entry.sendNoteDismissed && action.note === 'unsure')) return null;
    const { sendNote: _old, ...rest } = entry;
    updated = action.note ? { ...rest, sendNote: action.note } : action.dismissed ? { ...rest, sendNoteDismissed: true } : rest;
  }
  const changed = timeline.slice(); changed[index] = updated;
  return changed;
}
