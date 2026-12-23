// @vitest-environment jsdom
// ChatView's timeline gate must not drop a segment-less turn: that is exactly the shape the
// empty_response footer exists for, and mounting AssistantTurnBubble directly cannot see it. Scaffolding
// mirrors ChatView.test.tsx.
import { describe, it, expect, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';

function emptySessionState() {
  return {
    timeline: [] as any[],
    queuedMessages: [] as any[],
    toolCalls: new Map(),
    toolGroups: new Map(),
    assistantTurns: new Map(),
    activeTurnToolIds: new Set(),
    isThinking: false,
    promptProcessing: null,
    attentionState: 'ok',
    errorMessage: null,
    stallWarning: null,
    lastActivityAt: 0,
    lastOutputAt: 0,
    modelState: 'idle',
    modelInfo: null,
    modelLoadedBytes: 0,
    modelEverResident: false,
  };
}

const mocks = vi.hoisted(() => ({ state: {} as any }));

vi.mock('../src/renderer/state/chat-context', () => ({
  useChatState: () => mocks.state,
  useChatDispatch: () => vi.fn(),
}));

vi.mock('../src/renderer/state/ArtifactContext', () => {
  // ChatView reads the artifact store through narrow selectors.
  const state = { drawerOpenBySession: {}, drawerExpanded: false };
  return {
    useArtifactSelector: (select: (s: any) => unknown) => select(state),
    useArtifactDispatch: () => vi.fn(),
  };
});

if (typeof (globalThis as any).IntersectionObserver === 'undefined') {
  (globalThis as any).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };
}

import ChatView from '../src/renderer/components/ChatView';

/** A segment-less assistant turn, as minted by TRANSCRIPT_TURN_COMPLETE's
 *  abnormal-stopReason branch (chat-reducer.ts). */
function segmentlessTurn(stopReason: string | null) {
  return {
    id: 'turn_1',
    segments: [] as any[],
    timestamp: 1000,
    stopReason,
    model: null,
    usage: null,
    anthropicRequestId: null,
  };
}

function renderWithTurn(stopReason: string | null) {
  mocks.state = {
    ...emptySessionState(),
    timeline: [{ kind: 'assistant-turn', turnId: 'turn_1' }],
    assistantTurns: new Map([['turn_1', segmentlessTurn(stopReason)]]),
  };
  return render(<ChatView sessionId="s1" visible={true} sessionActive={true} />);
}

describe('ChatView timeline gate — segment-less turns (empty-step recovery)', () => {
  it('renders the empty_response footer for a segment-less turn (end-to-end through the gate)', () => {
    const { container } = renderWithTurn('empty_response');
    expect(container.textContent).toContain('The model returned an empty response twice. Trying again may help.');
  });

  it('still drops a segment-less turn that completed normally', () => {
    cleanup();
    const { container } = renderWithTurn('end_turn');
    expect(container.textContent).not.toContain('empty response');
  });

  it('still drops a segment-less turn with no stopReason at all', () => {
    cleanup();
    const { container } = renderWithTurn(null);
    expect(container.textContent).not.toContain('Response ended');
  });
});

// Keep going also follows a reply cut off at its length limit, thinking that used the whole allowance,
// and an empty reply, on the same row as the step limit's.
describe('ChatView Keep going row (native chats)', () => {
  const renderNative = (stopReason: string | null) => {
    mocks.state = {
      ...emptySessionState(),
      timeline: [{ kind: 'assistant-turn', turnId: 'turn_1' }],
      assistantTurns: new Map([['turn_1', segmentlessTurn(stopReason)]]),
    };
    return render(<ChatView sessionId="s1" visible={true} sessionActive={true} provider="native" />);
  };
  it('names the estimated amount under a reply that hit the spending pause, with Keep going', () => {
    cleanup();
    mocks.state = {
      ...emptySessionState(),
      timeline: [{ kind: 'assistant-turn', turnId: 'turn_1' }],
      assistantTurns: new Map([['turn_1', { ...segmentlessTurn('spend_limit'), usage: { spendPausedUsd: 0.524 } }]]),
    };
    const { container } = render(<ChatView sessionId="s1" visible={true} sessionActive={true} provider="native" />);
    expect(container.textContent).toContain('Paused after spending about $0.52 on this reply.');
    expect(container.textContent).toContain('Keep going');
  });
  it.each([
    ['max_steps', 'Stopped after reaching the step limit for one reply.'],
    ['spend_limit', 'Paused at your spending pause.'],
  ])('says why it stopped once, on the line with Keep going (%s)', (reason, line) => {
    cleanup();
    const { container, getByRole } = renderNative(reason);
    expect(container.textContent!.split(line)).toHaveLength(2);
    expect(container.textContent).not.toContain("The task isn't finished.");
    expect(getByRole('button', { name: 'Keep going' }).parentElement!.textContent).toContain(line);
  });
  it.each(['max_steps', 'max_tokens', 'thinking_exhausted', 'empty_response'])('shows Keep going after %s', (reason) => {
    cleanup();
    const { container } = renderNative(reason);
    expect(container.textContent).toContain('Keep going');
  });
  it('shows no Keep going after a normal ending, and says plainly what happened when thinking ran out', () => {
    cleanup();
    expect(renderNative('end_turn').container.textContent).not.toContain('Keep going');
    cleanup();
    expect(renderNative('thinking_exhausted').container.textContent).toContain('used up its whole reply allowance thinking');
  });
});
