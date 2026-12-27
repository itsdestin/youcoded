// After a fill resets a chat, a message waiting here that the fill's page shows as arrived is not kept beside its own copy.
import { describe, expect, it } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';

const S = 's';
const line = (uuid: string, text: string, timestamp: number) => ({ type: 'user-message' as const, sessionId: S, uuid, timestamp, data: { text } });
function filled(earlier: ReturnType<typeof line>[], page: ReturnType<typeof line>[]) {
  let s = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S });
  for (const e of earlier) s = chatReducer(s, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: e.uuid, text: e.data.text, timestamp: e.timestamp });
  s = chatReducer(s, { type: 'USER_PROMPT', sessionId: S, content: 'yes', timestamp: 1_000_000, sendId: 'w' });
  s = chatReducer(s, { type: 'SESSION_FILL_RESET', sessionId: S });
  s = chatReducer(s, { type: 'HISTORY_PAGE_LOADED', sessionId: S, events: page as never, cursor: null, hasMore: false });
  return s.get(S)!.timeline.filter((e) => e.kind === 'user').map((e) => (e.kind === 'user' ? !!e.pending : null));
}

describe('a waiting message and the page of a fresh fill', () => {
  it('is confirmed by a line this screen had not shown', () => {
    expect(filled([], [line('new', 'yes', 1_000_500)])).toEqual([false]);
  });
  it('is not confirmed by an identical line it had already shown', () => {
    expect(filled([line('old', 'yes', 999_000)], [line('old', 'yes', 999_000)])).toEqual([false, true]);
  });
  it('is not confirmed by an identical line written long before it was typed', () => {
    expect(filled([], [line('ancient', 'yes', 1_000)])).toEqual([false, true]);
  });
});
