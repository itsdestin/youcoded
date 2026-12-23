// @vitest-environment jsdom
// The boolean InputBar's stop button reads, across the transitions InputBar's tests drive.
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { ChatProvider, useChatDispatch } from '../state/chat-context';
import { useStreamingGate, isStoppableCompaction } from './useStreamingGate';

function Providers({ children }: { children: React.ReactNode }) {
  return <ChatProvider>{children}</ChatProvider>;
}

function useHarness() {
  const dispatch = useChatDispatch();
  const gate = useStreamingGate('s1');
  return { dispatch, gate };
}

describe('useStreamingGate', () => {
  it('is false for a session with no chat state', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    expect(result.current.gate).toBe(false);
  });

  it('is false for a freshly inited, idle session', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    expect(result.current.gate).toBe(false);
  });

  it('flips true once the session starts thinking (USER_PROMPT sets isThinking + attentionState ok)', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'hi', timestamp: 1 });
    });
    expect(result.current.gate).toBe(true);
  });

  // 'stuck' is the stall warning: the turn is still generating, so the gate stays true.
  it('STAYS true through the stall warning (stuck) — the turn is still running', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      result.current.dispatch({
        type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: 's1',
        stallWarning: { retryInMs: 15_000, willRetry: false },
      });
    });
    expect(result.current.gate).toBe(true);
  });

  // The parked card carries its own Stop, but the composer's must ALSO stay —
  // it is the control a phone user (no ESC key) already knows where to find,
  // and the card can be scrolled off screen while the composer never is.
  it('STAYS true while the turn is parked (stalled)', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      result.current.dispatch({
        type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: 's1', stalled: true,
      });
    });
    expect(result.current.gate).toBe(true);
  });

  // A Claude Code session reaches 'stuck' only through ATTENTION_STATE_CHANGED from the PTY classifier.
  // It keeps the Stop button (a phone has no ESC key); the click writes one ESC byte to the PTY.
  it('STAYS true when the PTY classifier flags a Claude Code session stuck', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      result.current.dispatch({ type: 'ATTENTION_STATE_CHANGED', sessionId: 's1', state: 'stuck' });
    });
    expect(result.current.gate).toBe(true);
  });

  // The other half of the CC input path: the classifier clearing back to 'ok'
  // must not disturb the gate either. Pinned so a future "fix" that special-
  // cases the classifier's dispatch can't silently flip only one direction.
  it('STAYS true when the PTY classifier clears a Claude Code session back to ok', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      result.current.dispatch({ type: 'ATTENTION_STATE_CHANGED', sessionId: 's1', state: 'stuck' });
    });
    act(() => {
      result.current.dispatch({ type: 'ATTENTION_STATE_CHANGED', sessionId: 's1', state: 'ok' });
    });
    expect(result.current.gate).toBe(true);
  });

  // Unchanged behavior, pinned so the exclusion list can't be emptied by
  // accident: a turn that has ENDED has nothing left to stop.
  it('is false once the provider errors — the turn is over', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      result.current.dispatch({ type: 'NATIVE_SESSION_ERROR', sessionId: 's1', message: 'boom' });
    });
    expect(result.current.gate).toBe(false);
  });

  it('is false once the session process exits — the turn is over', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      result.current.dispatch({ type: 'SESSION_PROCESS_EXITED', sessionId: 's1', exitCode: 1 });
    });
    expect(result.current.gate).toBe(false);
  });
});

describe('a summary the app runs shows Stop', () => {
  const pending = { compactionPending: { id: 'c', startedAt: 1, beforeContextTokens: null } };
  it('for built-in and Antigravity chats: without it a phone has no way to stop a long /compact', () => {
    expect(isStoppableCompaction(pending, 'native')).toBe(true);
    expect(isStoppableCompaction(pending, 'antigravity')).toBe(true);
    expect(isStoppableCompaction(pending, 'claude')).toBe(false);
    expect(isStoppableCompaction({ compactionPending: null }, 'native')).toBe(false);
  });
});
