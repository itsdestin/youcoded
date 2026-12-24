// A phone replays the computer's recent events when it connects: each reply keeps the time it was written.
import { afterEach, expect, it, vi } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import type { ChatState } from '../src/renderer/state/chat-types';

afterEach(() => vi.useRealTimers());

it('a reply that starts with a tool still being written keeps its own time when replayed later', () => {
  const written = Date.parse('2026-01-01T07:26:00Z');
  vi.useFakeTimers();
  vi.setSystemTime(written + 4 * 60_000);
  const ev = (type: string, uuid: string, data: Record<string, unknown>) => ({ type, sessionId: 's', uuid, timestamp: written, data }) as any;
  const events = [
    ev('user-message', 'u', { text: 'make a file' }),
    ev('assistant-thinking', 'p', { toolPreparing: { toolCallId: 't', toolName: 'Write', chars: 3 } }),
    ev('tool-use', 'a', { toolUseId: 't', toolName: 'Write', toolInput: {} }),
    ev('tool-result', 'r', { toolUseId: 't', toolResult: 'ok' }),
    ev('turn-complete', 'c', { stopReason: 'end_turn' }),
  ];
  let state: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 's' });
  for (const e of events) for (const action of eventToAction(e, { live: true })) state = chatReducer(state, action);
  const turns = [...state.get('s')!.assistantTurns.values()];
  expect(turns.map((t) => t.timestamp)).toEqual([written]);
});
