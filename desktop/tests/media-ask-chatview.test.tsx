// @vitest-environment jsdom
// Card #267 R10: the money card as the CHAT draws it — gone when another window answers, and kept per chat when the person switches chats.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => {
  const quiet = {
    timeline: [] as any[], queuedMessages: [] as any[], toolCalls: new Map(), toolGroups: new Map(), assistantTurns: new Map(), activeTurnToolIds: new Set(),
    isThinking: true, promptProcessing: null, attentionState: 'ok', errorMessage: null, stallWarning: null, lastActivityAt: 0, lastOutputAt: 0,
    modelState: 'idle', modelInfo: null, modelLoadedBytes: 0, modelEverResident: false, mediaAsk: null as any,
  };
  return { quiet, bySession: {} as Record<string, any>, artifact: { drawerOpenBySession: {} as Record<string, boolean>, drawerExpanded: false } };
});
vi.mock('../src/renderer/state/chat-context', () => ({
  useChatState: (id: string) => mocks.bySession[id] ?? mocks.quiet,
  useChatDispatch: () => vi.fn(),
}));
vi.mock('../src/renderer/components/SessionDrawer', () => ({ SessionDrawer: () => <div>Files</div> }));
vi.mock('../src/renderer/state/ArtifactContext', () => ({ useArtifactSelector: (sel: (s: any) => unknown) => sel(mocks.artifact), useArtifactDispatch: () => vi.fn() }));
vi.mock('../src/renderer/components/media/MediaAskCard', () => ({ MediaAskCard: ({ sessionId, ask }: any) => <div data-testid="ask-card">{sessionId}:{ask.id}</div> }));
if (typeof (globalThis as any).IntersectionObserver === 'undefined') {
  (globalThis as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
}
import { UnmemoizedChatView as ChatView } from '../src/renderer/components/ChatView';

const ask = (id: string) => ({ id, kind: 'approve', media: 'picture', prompt: 'p', at: 1 });
beforeEach(() => { mocks.bySession = {}; });
afterEach(cleanup);

describe('the media card in the chat pane', () => {
  it('disappears from the screen when another window answers (the fact clears)', () => {
    mocks.bySession.A = { ...mocks.quiet, mediaAsk: ask('ma_1') };
    const r = render(<ChatView sessionId="A" visible sessionActive />);
    expect(screen.getByTestId('ask-card')).toHaveTextContent('A:ma_1');
    mocks.bySession.A = { ...mocks.quiet, mediaAsk: null };
    r.rerender(<ChatView sessionId="A" visible sessionActive />);
    expect(screen.queryByTestId('ask-card')).toBeNull();
  });
  it('each chat keeps its own card when the person switches between chats', () => {
    mocks.bySession.A = { ...mocks.quiet, mediaAsk: ask('ma_A') };
    mocks.bySession.B = { ...mocks.quiet, mediaAsk: null };
    const r = render(<><ChatView sessionId="A" visible sessionActive /><ChatView sessionId="B" visible={false} sessionActive /></>);
    expect(screen.getAllByTestId('ask-card')).toHaveLength(1);
    r.rerender(<><ChatView sessionId="A" visible={false} sessionActive /><ChatView sessionId="B" visible sessionActive /></>);
    // A's card is still A's (hidden with its pane), and B still has none
    const cards = screen.getAllByTestId('ask-card');
    expect(cards).toHaveLength(1); expect(cards[0]).toHaveTextContent('A:ma_A');
    mocks.bySession.B = { ...mocks.quiet, mediaAsk: ask('ma_B') };
    r.rerender(<><ChatView sessionId="A" visible={false} sessionActive /><ChatView sessionId="B" visible sessionActive /></>);
    expect(screen.getAllByTestId('ask-card').map((c) => c.textContent).sort()).toEqual(['A:ma_A', 'B:ma_B']);
  });
});
