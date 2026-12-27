// A move shows in a chat's history as one event after the message it follows.
import type { TranscriptEvent } from '../shared/types';
import type { MoveMark } from './mesh/move-mark';

export function withMoveMarks(events: TranscriptEvent[], marks: readonly MoveMark[], sessionId: string): TranscriptEvent[] {
  const out = [...events];
  for (const m of marks) {
    let at = out.length - 1;
    // (the message's own events, and marks already placed after it, stay ahead of this one)
    while (at >= 0 && out[at].uuid !== m.afterUuid) at--;
    if (at < 0) continue;
    while (out[at + 1]?.type === 'chat-moved') at++;
    out.splice(at + 1, 0, { type: 'chat-moved', sessionId, uuid: m.id, timestamp: m.timestamp, data: { words: m.words } });
  }
  return out;
}
