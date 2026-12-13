// A reopened chat must show exactly the file's turns, in order, and identical prompts are separate turns (two-computer run 15: 11 user turns in the page, 5 on screen).
// The events are the real first page the Desktop test copy returned (user text trimmed to what matters; one assistant reply and a finished turn after each prompt).
import { describe, it, expect } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatState, ChatAction } from '../src/renderer/state/chat-types';
import type { TranscriptEvent } from '../src/shared/types';

const S = 'f6be5457';
const TEXTS = ['Write a 300-word note about tides.', 'DRAFT-L1 laptop wordsDRAFT-L2 laptop words | reply', 'Reply with exactly: LAPTOP-TURN-B',
  'Write a 900-word essay about the history of .', 'Write a 900-word essay about the history of .', 'Write a 900-word essay about the history of .', 'Write a 900-word essay about the history of .',
  'Write a 900-word essay about the history of stars.', 'Write a 900-word essay about the history of oceans.', 'Write a 900-word essay about the history of trains.', 'Write a 900-word essay about the history of maps.'];
const events = (): TranscriptEvent[] => TEXTS.flatMap((text, i) => {
  const t = 1_797_169_831_342 + i * 60_000;
  return [
    { type: 'user-message', sessionId: S, uuid: `user-${i}`, timestamp: t, data: { text, offset: 1000 + i * 1000 } },
    { type: 'assistant-text', sessionId: S, uuid: `asst-${i}`, timestamp: t + 5000, data: { text: `reply ${i}` } },
    { type: 'turn-complete', sessionId: S, uuid: `done-${i}`, timestamp: t + 6000, data: { stopReason: 'end_turn', model: 'm', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, promptsByParent: {} } } },
  ] as unknown as TranscriptEvent[];
});
const shown = (s: ChatState): string[] => s.get(S)!.timeline.filter((e: any) => e.kind === 'user').map((e: any) => e.message?.content ?? e.content ?? e.text);

describe('history page: every prompt is its own turn', () => {
  it('shows all 11 prompts of a page in order, the four identical ones included', () => {
    let s: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S } as ChatAction);
    s = chatReducer(s, { type: 'HISTORY_PAGE_LOADED', sessionId: S, events: events(), cursor: null, hasMore: false } as ChatAction);
    expect(shown(s)).toEqual(TEXTS);
  });
});
