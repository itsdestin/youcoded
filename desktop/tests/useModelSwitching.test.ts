// @vitest-environment jsdom
// The check that a model switch took effect belongs to the chat it was made in, not to whichever is open later.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useModelSwitching } from '../src/renderer/hooks/useModelSwitching';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

afterEach(() => { cleanup(); delete (window as any).claude; });

it('ignores the replies of another chat, and reports and retries the chat that was switched', () => {
  const listeners = new Set<(e: any) => void>();
  const setPreference = vi.fn();
  (window as any).claude = {
    on: { transcriptEvent: (cb: (e: any) => void) => { listeners.add(cb); return cb; } },
    off: (_c: string, cb: (e: any) => void) => listeners.delete(cb),
    model: { setPreference },
  };
  const emit = (sessionId: string, type: string, model?: string) => act(() => { listeners.forEach((l) => l({ sessionId, type, data: { model } })); });
  const notices: any[] = [];
  const hear = (e: Event) => notices.push((e as CustomEvent).detail);
  window.addEventListener(APP_NOTICE_EVENT, hear);

  const sessions = [{ id: 'a', provider: 'claude' }, { id: 'b', provider: 'claude' }];
  const sessionModels = new Map();
  const registry = { dispatch: vi.fn(), get: () => ({ moved: new Set() }) } as any;
  const guardedPtySend = vi.fn(() => true);
  const hook = renderHook(({ sessionId }) => useModelSwitching({ sessionId, sessions, sessionModels, currentModel: 'sonnet', registry, guardedPtySend }), { initialProps: { sessionId: 'a' } });
  act(() => { hook.result.current.switchSessionModel('a', 'opus'); });

  hook.rerender({ sessionId: 'b' });
  setPreference.mockClear();
  emit('b', 'user-message');
  emit('b', 'assistant-text', 'claude-sonnet-4-5');
  expect(notices).toEqual([]);
  expect(setPreference).not.toHaveBeenCalled();

  // The switched chat answers with the old model while the person is still elsewhere.
  emit('a', 'user-message');
  emit('a', 'assistant-text', 'claude-sonnet-4-5');
  expect(notices.map((n) => n.message)).toEqual(["Couldn't switch to Opus."]);
  act(() => { notices[0].action.onClick(); });
  expect(guardedPtySend).toHaveBeenLastCalledWith('a', '/model opus\r', undefined);
  window.removeEventListener(APP_NOTICE_EVENT, hear);
});
