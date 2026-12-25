// @vitest-environment jsdom
// An unconfirmed send gets ONE recovery Enter. It used to be re-tracked after that retry, so every later
// change to the chat pressed Enter in Claude Code again, into whatever was half typed in its terminal.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { ChatProvider, useChatDispatch } from '../src/renderer/state/chat-context';
import { holdForStartingChat, resetHeldMessages, takeFirstMessage } from '../src/renderer/state/past-chat-reader';
import { useSubmitConfirmation } from '../src/renderer/hooks/useSubmitConfirmation';

afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as any).claude; });

function mount() {
  const sendInput = vi.fn();
  (window as any).claude = { session: { sendInput } };
  let dispatch!: ReturnType<typeof useChatDispatch>;
  function Harness() {
    dispatch = useChatDispatch();
    useSubmitConfirmation({ activeSessionId: 's', activeViewMode: 'chat', providerForSession: () => 'claude' });
    return null;
  }
  render(<ChatProvider><Harness /></ChatProvider>);
  act(() => { dispatch({ type: 'SESSION_INIT', sessionId: 's' }); });
  return { sendInput, dispatch: (a: Parameters<typeof dispatch>[0]) => act(() => { dispatch(a); }) };
}

describe('lost-Enter recovery', () => {
  it('waits while the message is held for a chat still starting, then covers its real send', () => {
    vi.useFakeTimers();
    const { sendInput, dispatch } = mount();
    holdForStartingChat('s', 's', { words: 'early', paths: [], sendId: 'h1' });
    dispatch({ type: 'USER_PROMPT', sessionId: 's', content: 'early', timestamp: 1, sendId: 'h1', noTurn: true });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(sendInput).not.toHaveBeenCalled();
    takeFirstMessage('s');
    act(() => { vi.advanceTimersByTime(9_000); });
    expect(sendInput).toHaveBeenCalledTimes(1);
    resetHeldMessages();
  });
  it('never presses Enter for a message kept as "didn\'t send": it was never typed into Claude Code', () => {
    vi.useFakeTimers();
    const { sendInput, dispatch } = mount();
    dispatch({ type: 'UNSENT_RETAINED', sessionId: 's', content: 'hi', timestamp: 1, sendId: 'x1', note: 'not-sent' });
    dispatch({ type: 'UNSENT_RETAINED', sessionId: 's', content: 'there', timestamp: 2, sendId: 'x2', note: 'unsure' });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(sendInput).not.toHaveBeenCalled();
  });
  it.each([
    ['Dismiss is pressed on its note', { note: null, dismissed: true as const }],
    ['the computer later answers that it received it', { note: null, dismissed: undefined }],
  ])('still never presses Enter for a kept message after %s', (_how, change) => {
    vi.useFakeTimers();
    const { sendInput, dispatch } = mount();
    dispatch({ type: 'UNSENT_RETAINED', sessionId: 's', content: 'hi', timestamp: 1, sendId: 'x1', note: 'unsure' });
    dispatch({ type: 'SEND_NOTE', sessionId: 's', sendId: 'x1', ...change });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(sendInput).not.toHaveBeenCalled();
  });
  it('presses no second Enter when a note on a typed message comes and goes', () => {
    vi.useFakeTimers();
    const { sendInput, dispatch } = mount();
    dispatch({ type: 'USER_PROMPT', sessionId: 's', content: 'typed', timestamp: 1, sendId: 'p1' });
    act(() => { vi.advanceTimersByTime(9_000); });
    expect(sendInput).toHaveBeenCalledTimes(1);
    dispatch({ type: 'SEND_NOTE', sessionId: 's', sendId: 'p1', note: 'unsure' });
    dispatch({ type: 'SEND_NOTE', sessionId: 's', sendId: 'p1', note: null });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(sendInput).toHaveBeenCalledTimes(1);
  });
  it('presses Enter once for an unconfirmed message, however often the chat changes afterwards', () => {
    vi.useFakeTimers();
    const { sendInput, dispatch } = mount();
    dispatch({ type: 'USER_PROMPT', sessionId: 's', content: '/sync', timestamp: 1, noTurn: true });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(sendInput).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) {
      dispatch({ type: 'MODEL_SWITCH_MARKER', sessionId: 's', markerId: `m${i}`, timestamp: 2 + i, label: 'Model switched' });
      act(() => { vi.advanceTimersByTime(60_000); });
    }
    expect(sendInput).toHaveBeenCalledTimes(1);
  });
});
