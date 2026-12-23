// @vitest-environment jsdom
// Perf guard: under one ChatProvider, a whole-map subscription (useChatStateMap) sits beside the cached
// selector (useSessionAttention), and dispatches that leave each session's (status, attentionState,
// awaitingApproval) triple unchanged are counted. The first re-renders on every one; the second must not.
import { useEffect } from 'react';
import { describe, it, expect } from 'vitest';
import { render, act } from '@testing-library/react';
import { ChatProvider, useChatDispatch, useChatStateMap } from '../state/chat-context';
import { useSessionAttention } from './useSessionAttention';

const SESSIONS = [{ id: 's1' }];

function makeCounter() { return { commits: 0 }; }

// Counts commits via a no-dep effect (runs once per committed render).
function OldPatternProbe({ counter }: { counter: { commits: number } }) {
  useChatStateMap();                       // old: subscribes to the whole map
  useEffect(() => { counter.commits += 1; });
  return null;
}
function NewPatternProbe({ counter }: { counter: { commits: number } }) {
  useSessionAttention(SESSIONS, null);   // new: cached selector
  useEffect(() => { counter.commits += 1; });
  return null;
}

let capturedDispatch: ((a: any) => void) | null = null;
function DispatchCapture() {
  capturedDispatch = useChatDispatch();
  return null;
}

describe('chat-state re-render: old whole-map subscription vs new cached selector', () => {
  it('the selector skips dispatches that do not change a session dot triple', () => {
    const oldC = makeCounter();
    const newC = makeCounter();
    capturedDispatch = null;

    render(
      <ChatProvider>
        <DispatchCapture />
        <OldPatternProbe counter={oldC} />
        <NewPatternProbe counter={newC} />
      </ChatProvider>,
    );
    const dispatch = capturedDispatch!;

    // Bring s1 to a steady "thinking / green dot" state. Both probes commit for
    // these because the triple genuinely changes (absent → gray → green).
    act(() => { dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });
    act(() => { dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'go', timestamp: 1 }); });

    const oldBaseline = oldC.commits;
    const newBaseline = newC.commits;

    // Five more prompts while s1 is already thinking change its state but not its dot triple, so the
    // selector returns the SAME Map reference.
    const NOOP_TRIPLE_DISPATCHES = 5;
    for (let i = 0; i < NOOP_TRIPLE_DISPATCHES; i++) {
      act(() => { dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: `again ${i}`, timestamp: 10 + i }); });
    }

    const oldDelta = oldC.commits - oldBaseline;
    const newDelta = newC.commits - newBaseline;

    // The old whole-map subscriber committed once per dispatch.
    expect(oldDelta).toBe(NOOP_TRIPLE_DISPATCHES);
    // The cached selector committed ZERO extra times — the whole point.
    expect(newDelta).toBe(0);
  });

  it('the selector DOES re-render when a dispatch changes the dot triple', () => {
    const newC = makeCounter();
    capturedDispatch = null;

    render(
      <ChatProvider>
        <DispatchCapture />
        <NewPatternProbe counter={newC} />
      </ChatProvider>,
    );
    const dispatch = capturedDispatch!;

    act(() => { dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); });   // → gray
    const afterInit = newC.commits;
    act(() => { dispatch({ type: 'USER_PROMPT', sessionId: 's1', content: 'go', timestamp: 1 }); }); // gray → green
    // A real triple change (gray → green) MUST commit, or the dots would freeze.
    expect(newC.commits).toBeGreaterThan(afterInit);
  });
});
