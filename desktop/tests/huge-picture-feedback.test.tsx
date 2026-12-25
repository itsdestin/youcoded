// @vitest-environment jsdom
// A very large picture takes seconds to shrink before it can be sent: the screen must say so, and Stop must work.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, cleanup, renderHook, act } from '@testing-library/react';
import { sendToNative } from '../src/renderer/state/submit-outgoing';
import { usePreparingPicture } from '../src/renderer/state/preparing-picture-store';
import { createChatStore } from '../src/renderer/state/chat-context';
import ThinkingIndicator from '../src/renderer/components/ThinkingIndicator';

afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => vi.useFakeTimers());

function screen() {
  let answer!: (v: unknown) => void;
  const send = vi.fn(() => new Promise((r) => { answer = r; }));
  (window as any).claude = { native: { send } };
  const store = createChatStore();
  store.dispatch({ type: 'SESSION_INIT', sessionId: 's' });
  const bubbles = () => store.getSession('s').timeline.filter((e) => e.kind === 'user');
  const go = (paths: string[], drawNow = true) => sendToNative({ sessionId: 's', provider: 'native', ptyText: 'look', content: 'look', paths, dispatch: (a) => store.dispatch(a), drawNow });
  return { store, bubbles, go, answer: async (v: unknown) => { await act(async () => { answer(v); }); } };
}

describe('sending a picture the computer has to shrink', () => {
  it('draws the message and the waiting line at once, then says it is preparing until the computer answers', async () => {
    const s = screen();
    const preparing = renderHook(() => usePreparingPicture('s'));
    let out!: Promise<unknown>;
    act(() => { out = s.go(['/a/huge.PNG']); });
    expect(s.bubbles()).toHaveLength(1);
    expect(s.store.getSession('s').isThinking).toBe(true);
    expect(preparing.result.current).toBe(false);   // a small picture answers first: no flash of words
    act(() => { vi.advanceTimersByTime(800); });
    expect(preparing.result.current).toBe(true);
    await s.answer({ status: 'sent' });
    await out;
    expect(preparing.result.current).toBe(false);
    expect(s.bubbles()).toHaveLength(1);
  });

  it('a message with no picture, or behind a running turn, waits for the answer as before', async () => {
    for (const [paths, drawNow] of [[['/a/notes.pdf'], true], [['/a/huge.png'], false]] as const) {
      const s = screen();
      let out!: Promise<unknown>;
      act(() => { out = s.go([...paths], drawNow); });
      expect(s.bubbles()).toHaveLength(0);
      await s.answer({ status: 'sent' });
      await out;
    }
  });

  it('the line says so in plain words', () => {
    const view = render(<ThinkingIndicator preparingPicture lastOutputAt={Date.now()} />);
    expect(view.getByTestId('thinking-indicator').textContent).toContain('Preparing your picture…');
  });
});
