// A new chat's history page is asked for again when its first line arrives live, so the page can already hold the reply
// the live feed has not delivered yet. The reply must not be drawn above the message it answers.
import { describe, it, expect } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatAction, ChatState } from '../src/renderer/state/chat-types';

const sessionId = 's';
const line = (type: 'user-message' | 'assistant-text', uuid: string, text: string) => ({ type, sessionId, uuid, timestamp: 2000, data: { text } }) as never;
const run = (...actions: ChatAction[]) => actions.reduce((state: ChatState, a) => chatReducer(state, a), new Map() as ChatState);
const order = (state: ChatState) => state.get(sessionId)!.timeline.map((e) => e.kind);

describe('a first history page that lands between the message and its reply', () => {
  const sent: ChatAction[] = [
    { type: 'SESSION_INIT', sessionId },
    { type: 'USER_PROMPT', sessionId, content: 'hi', timestamp: 1000 },
    { type: 'TRANSCRIPT_USER_MESSAGE', sessionId, uuid: 'u1', text: 'hi', timestamp: 2000 },
  ];
  const page: ChatAction = { type: 'HISTORY_PAGE_LOADED', sessionId, events: [line('user-message', 'u1', 'hi'), line('assistant-text', 'a1', 'HELLO')], cursor: null, hasMore: false };
  const live: ChatAction = { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId, uuid: 'a1', text: 'HELLO', timestamp: 2000 };

  it('keeps the message above the reply, with the reply drawn once', () => {
    const state = run(...sent, page, live);
    expect(order(state)).toEqual(['user', 'assistant-turn']);
    expect([...state.get(sessionId)!.assistantTurns.values()].flatMap((t) => t.segments)).toHaveLength(1);
  });

  it('still puts earlier history above what is on screen', () => {
    const older: ChatAction = { ...page, events: [line('user-message', 'u0', 'before'), line('assistant-text', 'a0', 'ok'), line('user-message', 'u1', 'hi')] } as ChatAction;
    expect(order(run(...sent, older))).toEqual(['user', 'assistant-turn', 'user']);
  });
});
