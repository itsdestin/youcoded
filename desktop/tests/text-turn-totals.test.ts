import { describe, it, expect } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatState } from '../src/renderer/state/chat-types';

const SESSION = 's1';

// A Claude Code line with reply text + end_turn emits both events with ONE uuid.
describe('totals for a turn ending in a text reply', () => {
  it('counts the turn once, and not again on re-delivery', () => {
    let s: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SESSION });
    s = chatReducer(s, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'U', text: 'hello', timestamp: 1 } as any);
    const tc = {
      type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION, uuid: 'U', timestamp: 2,
      stopReason: 'end_turn', model: null, anthropicRequestId: null,
      usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 },
    } as any;
    s = chatReducer(s, tc);
    expect(s.get(SESSION)!.totals.inputTokens).toBe(100);
    s = chatReducer(s, tc);
    expect(s.get(SESSION)!.totals.inputTokens).toBe(100);
  });
});
