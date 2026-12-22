// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { ChatProvider, useChatDispatch, useChatStore } from '../state/chat-context';
import { useSessionAttention } from './useSessionAttention';
import type { SessionSummary } from '../../shared/session-summary-types';

const SESSIONS = [{ id: 's1' }, { id: 's2' }];

function Providers({ children }: { children: React.ReactNode }) {
  return <ChatProvider>{children}</ChatProvider>;
}

function useHarness() {
  const dispatch = useChatDispatch();
  const attention = useSessionAttention(SESSIONS, null);
  return { dispatch, attention };
}

describe('useSessionAttention', () => {
  it('returns gray for a session with no chat state and for a freshly inited one', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    expect(result.current.attention.get('s1')?.status).toBe('gray');
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    expect(result.current.attention.get('s1')?.status).toBe('gray');
    expect(result.current.attention.get('s1')?.attentionState).toBe('ok');
    expect(result.current.attention.get('s1')?.awaitingApproval).toBe(false);
  });

  it('flips to green when a session starts thinking (USER_PROMPT sets isThinking)', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({
        type: 'USER_PROMPT', sessionId: 's1', content: 'hi', timestamp: 1,
      });
    });
    expect(result.current.attention.get('s1')?.status).toBe('green');
  });

  it('flips to red + awaitingApproval when a permission request lands', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({
        type: 'PERMISSION_REQUEST', sessionId: 's1', toolName: 'Bash',
        input: { command: 'ls' }, requestId: 'req-1',
      });
    });
    expect(result.current.attention.get('s1')?.status).toBe('red');
    expect(result.current.attention.get('s1')?.awaitingApproval).toBe(true);
  });

  it('flips to red + awaitingApproval when a password request lands on a running Bash call', () => {
    // Bug (Destin, real-machine dogfood): the session read as still working
    // while the password card waited — nothing marked it as needing input.
    // PASSWORD_REQUEST flips the tool's status to 'awaiting-approval'
    // (chat-reducer.ts), the SAME field this hook already reads generically
    // for a permission ask — no password-specific branch needed here.
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({
        type: 'TRANSCRIPT_TOOL_USE', timestamp: 1, sessionId: 's1', uuid: 'u1', toolUseId: 'bash-1',
        toolName: 'Bash', toolInput: { command: 'sudo apt update' },
      });
    });
    expect(result.current.attention.get('s1')?.status).toBe('green'); // running, no ask yet
    act(() => {
      result.current.dispatch({
        type: 'PASSWORD_REQUEST', sessionId: 's1', requestId: 'req-1', toolUseId: 'bash-1',
        command: 'sudo apt update',
      });
    });
    expect(result.current.attention.get('s1')?.status).toBe('red');
    expect(result.current.attention.get('s1')?.awaitingApproval).toBe(true);
  });

  it('keeps Map IDENTITY stable when a dispatch changes no triple (the perf contract)', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => {
      result.current.dispatch({
        type: 'USER_PROMPT', sessionId: 's1', content: 'first', timestamp: 1,
      });
    });
    const afterThinking = result.current.attention;
    expect(afterThinking.get('s1')?.status).toBe('green');
    // Second prompt while ALREADY thinking: timeline grows, isThinking stays
    // true → no triple changes → the selector must return the SAME Map object.
    act(() => {
      result.current.dispatch({
        type: 'USER_PROMPT', sessionId: 's1', content: 'second', timestamp: 2,
      });
    });
    expect(result.current.attention).toBe(afterThinking);
  });

  it('changes identity when a triple actually changes', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    const before = result.current.attention;
    act(() => {
      result.current.dispatch({
        type: 'USER_PROMPT', sessionId: 's1', content: 'go', timestamp: 1,
      });
    });
    expect(result.current.attention).not.toBe(before);   // gray → green
  });

  // Every store notification (each streamed word, in any tab) runs the
  // snapshot. It used to recompute every session, walking each one's whole
  // tool history for helper asks, only to find nothing changed.
  it('does not re-walk any session whose colour inputs a notification left alone', () => {
    const { result } = renderHook(() => ({ ...useHarness(), store: useChatStore() }), { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's2' }); });
    act(() => { result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'go', timestamp: 1 }); });
    // Count walks of each session's tool map (the helper-ask scan iterates it).
    let walks = 0;
    for (const id of ['s1', 's2']) {
      const tools = result.current.store.getState().get(id)!.toolCalls;
      const real = tools.values.bind(tools);
      tools.values = () => { walks++; return real(); };
    }
    // Timeline grows, the tool map and every colour input stay put.
    for (let i = 0; i < 5; i++) {
      act(() => { result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: `more ${i}`, timestamp: 2 + i }); });
    }
    expect(walks).toBe(0);
    expect(result.current.attention.get('s1')?.status).toBe('green');
  });

  it('still recomputes a session when a colour input changes', () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => { result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'go', timestamp: 1 }); });
    expect(result.current.attention.get('s1')?.status).toBe('green');
    act(() => {
      result.current.dispatch({
        type: 'PERMISSION_REQUEST', sessionId: 's1', toolName: 'Bash',
        input: { command: 'ls' }, requestId: 'req-1',
      });
    });
    expect(result.current.attention.get('s1')?.status).toBe('red');
  });

  const summary = (over: Partial<SessionSummary>) => ({ s1: { working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ...over } });
  const withSummaries = () => renderHook(
    ({ summaries }: { summaries: Record<string, SessionSummary> | null }) => ({ dispatch: useChatDispatch(), attention: useSessionAttention([{ id: 's1' }], summaries) }),
    { wrapper: Providers, initialProps: { summaries: null as Record<string, SessionSummary> | null } },
  );

  it('goes from green to blue with no grey between, though this window hears the turn end before the computer says "ready"', () => {
    const { result, rerender } = withSummaries();
    const status = () => result.current.attention.get('s1')?.status;
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => { result.current.dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'go', timestamp: 1 }); });
    rerender({ summaries: summary({ working: true }) });
    act(() => { result.current.dispatch({ type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: 's1', uuid: 'u', timestamp: 2 } as any); });
    expect(status()).toBe('green');
    rerender({ summaries: summary({ ready: true }) });
    expect(status()).toBe('blue');
    rerender({ summaries: summary({}) });
    expect(status()).toBe('gray');
  });

  it('stays green while something from the reply still runs, and red wins over both', () => {
    const { result, rerender } = withSummaries();
    act(() => { result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    rerender({ summaries: summary({ holding: true }) });
    expect(result.current.attention.get('s1')?.status).toBe('green');
    act(() => { result.current.dispatch({ type: 'PERMISSION_REQUEST', sessionId: 's1', toolName: 'Bash', input: { command: 'ls' }, requestId: 'r' }); });
    expect(result.current.attention.get('s1')?.status).toBe('red');
  });
});
