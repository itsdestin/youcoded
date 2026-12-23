import type { TranscriptEvent } from '../../shared/types';
import type { ChatAction } from './chat-types';
import { eventToAction } from './transcript-event-actions';

/** Every action of one history event: taking only the first loses a compaction's marker or
 *  its bill. */
export function pageEventToActions(event: TranscriptEvent, opts: { restoreCompaction?: boolean } = {}): ChatAction[] {
  return eventToAction(event, { ...opts, live: false });
}
