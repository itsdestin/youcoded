import type { TimelineEntry } from './chat-types';

/**
 * Where the model's context begins: entries above `index` are faded as archived. Only `compact`
 * and `clear` are boundaries. A native compaction keeps a recent tail and its marker lands after
 * it, so `retainedFromUuid` moves the line up; if that message is not in the timeline, keep the
 * previous line (under-dimming is safe). Outside ChatView so a test imports the real thing.
 */
export function findArchiveBoundary(
  timeline: readonly TimelineEntry[],
  // The buddy feed passes ['compact'].
  variants: ReadonlyArray<'compact' | 'clear'> = ['compact', 'clear'],
): {
  index: number;
  kind: 'compact' | 'clear' | null;
} {
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i];
    if (e.kind !== 'system-marker' || (e.marker.variant !== 'compact' && e.marker.variant !== 'clear')
        || !variants.includes(e.marker.variant)) continue;
    const retained = e.marker.retainedFromUuid;
    if (retained === undefined) return { index: i, kind: e.marker.variant };
    const start = retained === null ? -1
      // A kept turn can open with a message or a /skill (card id `skill-<event uuid>`).
      : timeline.findIndex((entry, j) => j < i && ((entry.kind === 'user' && entry.uuid === retained)
        || (entry.kind === 'skill-invocation' && entry.id === `skill-${retained}`)));
    if (start >= 0) return { index: start, kind: e.marker.variant };
  }
  return { index: -1, kind: null };
}

/** Hover text for an archived entry. No "Claude": it may be another model. */
export function archivedTooltip(kind: 'compact' | 'clear' | null): string {
  return kind === 'clear'
    ? 'Cleared — still here to read, but the assistant no longer sees it'
    : 'Summarized — the assistant has a summary of this, not the exact words';
}
