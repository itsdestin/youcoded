import { createHash } from 'node:crypto';
import type { TranscriptEvent } from '../../shared/types';
import type { PersistedEventReference } from './session-store';

// Live metadata only: mutating a saved source would invalidate digests and portable references.
export function withLiveCompactionOperation(event: TranscriptEvent, operation?: { id: string }): TranscriptEvent {
  return event.type === 'compact-summary' && !event.data.autoCompaction && operation
    ? { ...event, data: { ...event.data, operationId: operation.id } } : event;
}

// Binds a summary's cut to the committed transcript prefix, to detect damage or shifted records. Not
// a signature against someone who can rewrite the whole file.
export function compactionSourceDigest(events: readonly TranscriptEvent[], summary: string, record: {
  generation: number; sourceRevision: number;
  resumeFrom: PersistedEventReference; coveredThrough: PersistedEventReference;
}): string {
  return createHash('sha256').update(JSON.stringify({
    protocol: 'native-compaction-v1', summary,
    generation: record.generation, sourceRevision: record.sourceRevision,
    resumeFrom: record.resumeFrom, coveredThrough: record.coveredThrough,
    events,
  })).digest('hex');
}
