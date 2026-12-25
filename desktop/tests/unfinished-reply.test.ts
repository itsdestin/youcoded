// A reopened chat whose last reply never finished says so, with one way to go on.
import { describe, it, expect } from 'vitest';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { serializeChatState, deserializeChatState, type ChatState } from '../src/renderer/state/chat-types';
import { unfinishedToShow } from '../src/renderer/state/unfinished-reply';
import type { TranscriptEvent } from '../src/shared/types';

const ev = (type: string, uuid: string, data: object) => ({ type, sessionId: 's', uuid, timestamp: 1, data }) as TranscriptEvent;
const failed = (errorCode: string) => ev('session-error', 'e', { text: 'x', errorKind: 'temporary', errorCode });

function reopen(events: TranscriptEvent[]): ChatState {
  let state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 's' });
  return chatReducer(state, { type: 'HISTORY_PAGE_LOADED', sessionId: 's', events, cursor: null, hasMore: false, reconcileInterrupted: true });
}

describe('a reply that never finished', () => {
  const asked = ev('user-message', 'u', { text: 'hi' });
  const partial = ev('assistant-text', 'a', { text: 'half', partId: 'p' });

  it('replays a passing failure as a quiet row, not the red card', () => {
    const state = reopen([asked, failed('overloaded')]).get('s')!;
    expect(state.attentionState).toBe('ok');
    expect(unfinishedToShow(state)).toBe('failed');
  });

  it('names the app closing, after a half-written reply too', () => {
    expect(unfinishedToShow(reopen([asked, partial, failed('cut-off')]).get('s')!)).toBe('cut-off');
  });

  it.each(['overloaded', 'cut-off'])('keeps the half reply marked Interrupted once the row is gone (%s)', (code) => {
    const state = reopen([asked, partial, failed(code), ev('user-message', 'u2', { text: 'again' }),
      ev('assistant-text', 'a2', { text: 'whole', partId: 'p2' })]).get('s')!;
    expect([...state.assistantTurns.values()].map((t) => t.stopReason)).toEqual(['interrupted', null]);
  });

  it('is gone once anything newer is said, and while a reply runs', () => {
    expect(unfinishedToShow(reopen([asked, failed('overloaded'), ev('user-message', 'u2', { text: 'again' })]).get('s')!)).toBeNull();
    let state = reopen([asked, failed('overloaded')]);
    state = chatReducer(state, eventToAction(ev('user-message', 'u3', { text: 'next' }), { live: true })[0]);
    expect(unfinishedToShow(state.get('s')!)).toBeNull();
  });

  it('a model switch after it keeps the row', () => {
    let state = reopen([asked, failed('overloaded')]);
    state = chatReducer(state, { type: 'MODEL_SWITCH_MARKER', sessionId: 's', markerId: 'm', timestamp: 2, label: 'Model switched to X' });
    expect(unfinishedToShow(state.get('s')!)).toBe('failed');
  });

  it('survives the copy another window or phone is given', () => {
    const copy = deserializeChatState(JSON.parse(JSON.stringify(serializeChatState(reopen([asked, failed('overloaded')])))));
    expect(unfinishedToShow(copy.get('s')!)).toBe('failed');
  });
});
