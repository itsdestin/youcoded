// Try again / Keep going sends no message, so nothing told any screen a turn had begun until the model's
// first output: the red card sat there with no thinking indicator. The computer now says so itself.
import { describe, it, expect } from 'vitest';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { SessionRecords } from '../src/main/session-record';

const started = { sessionId: 's', type: 'assistant-thinking' as const, uuid: 'u1', timestamp: 5, data: { turnStarted: true as const } };

describe('a continued turn shows as running at once', () => {
  it('replaces the error card with a running turn', () => {
    let state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 's' });
    state = chatReducer(state, { type: 'NATIVE_SESSION_ERROR', sessionId: 's', message: 'bad' } as never);
    expect(state.get('s')!.attentionState).toBe('error');
    for (const action of eventToAction(started as never, { live: true })) state = chatReducer(state, action);
    expect(state.get('s')).toMatchObject({ isThinking: true, attentionState: 'ok', errorMessage: null });
  });
  it('marks the chat working in the computer\'s record, for the chat list and screens that open now', () => {
    const records = new SessionRecords(); records.begin('s');
    records.note('s', 'transcript:event', started);
    expect(records.facts('s')).toMatchObject({ working: true, attention: 'ok' });
  });
});
